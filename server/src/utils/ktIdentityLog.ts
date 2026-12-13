// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// The identifier comes from the client, so it is verified against the caller's own hash: the log is public.

import { incCounter, KT_WRITES } from './metrics.js';
import { dayBucket } from './temporalBucket.js';
import { identifierLookupCandidates } from './atRestSecrets.js';
import {
  KT_KEY_VERSION_ROTATION,
  publishKeyTransparencyEntry,
  type KtCommitResult,
  type KtTransport,
} from './keyTransparency.js';

export type KtStoredIdentifierLookup = (userId: string) => Promise<string | null>;

export interface IdentityKeyChangeInput {
  userId: string;
  usernameHash?: string | null;
  pqIdentityKey?: Uint8Array | null;
  signingKeyV2?: Uint8Array | null;
  keyVersion?: number;
}

export interface IdentityKeyChangeDeps {
  lookupStoredIdentifier?: KtStoredIdentifierLookup;
  transport?: KtTransport;
  now?: number;
}

const defaultLookup: KtStoredIdentifierLookup = async (userId) => {
  const { prisma } = await import('../lib/prisma.js');
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { usernameHash: true },
  });
  return user?.usernameHash ?? null;
};

export async function publishIdentityKeyChange(
  input: IdentityKeyChangeInput,
  deps: IdentityKeyChangeDeps = {}
): Promise<KtCommitResult> {
  const { pqIdentityKey, signingKeyV2 } = input;
  if (!pqIdentityKey?.length || !signingKeyV2?.length) {
    incCounter(KT_WRITES, { result: 'invalid' });
    console.warn('[KT] Perubahan kunci identitas dilewati: kunci wajib tidak lengkap.');
    return { ok: false, reason: 'IDENTITY_KEYS_MISSING' };
  }

  if (!process.env.KT_V2_SERVER_URL && !deps.transport) {
    return { ok: false, skipped: 'DISABLED' };
  }

  const raw = input.usernameHash?.trim();
  if (!raw) {
    incCounter(KT_WRITES, { result: 'no_identifier' });
    console.warn(
      '[KT] Perubahan kunci identitas tidak tercatat: klien tidak mengirim identifier ' +
        '(search key tidak bisa diturunkan server). Lihat docs/32 §32.7 poin 2.'
    );
    return { ok: false, reason: 'KT_IDENTIFIER_MISSING' };
  }

  const lookup = deps.lookupStoredIdentifier ?? defaultLookup;
  let stored: string | null = null;
  try {
    stored = await lookup(input.userId);
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'UNKNOWN';
    incCounter(KT_WRITES, { result: 'error' });
    console.error(`[KT] Gagal memverifikasi kepemilikan identifier rotasi: ${reason}`);
    return { ok: false, reason };
  }

  if (!stored || !identifierLookupCandidates(raw).includes(stored)) {
    incCounter(KT_WRITES, { result: 'identifier_mismatch' });
    console.warn('[KT] Perubahan kunci identitas dilewati: identifier bukan milik akun pemanggil.');
    return { ok: false, reason: 'KT_IDENTIFIER_MISMATCH' };
  }

  return publishKeyTransparencyEntry(
    {
      usernameHash: raw,
      pqIdentityKey,
      signingKeyV2,
      keyVersion: input.keyVersion ?? KT_KEY_VERSION_ROTATION,
      updatedAtDay: Math.floor(dayBucket().getTime() / 86_400_000),
    },
    { transport: deps.transport, now: deps.now }
  );
}

export function identityKeysChanged(
  before:
    | { pqPublicKey?: Uint8Array | null; signingKeyV2?: Uint8Array | null }
    | null
    | undefined,
  after: { pqIdentityKey?: Uint8Array | null; signingKeyV2?: Uint8Array | null }
): boolean {
  if (!before?.pqPublicKey?.length || !before.signingKeyV2?.length) return true;
  const samePq = Buffer.from(before.pqPublicKey).equals(
    Buffer.from(after.pqIdentityKey ?? new Uint8Array(0))
  );
  const sameSigningV2 = Buffer.from(before.signingKeyV2).equals(
    Buffer.from(after.signingKeyV2 ?? new Uint8Array(0))
  );
  return !(samePq && sameSigningV2);
}
