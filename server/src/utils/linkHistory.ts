// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { ML_DSA_65_PUBLIC_KEY_BYTES, ML_DSA_65_SIGNATURE_BYTES } from '@nyx/shared';

import type { LinkingSealer, LinkingStore } from './deviceLinking.js';

export const LINK_HISTORY_TTL_SECONDS = 1800;

export const LINK_HISTORY_PRESIGN_TTL_SECONDS = 600;

export const LINK_HISTORY_INTENT_TTL_SECONDS = 600;

export const HISTORY_DIGEST_PATTERN = /^[0-9a-f]{64}$/;

export const HISTORY_SEALED_KEY_MAX_CHARS = 4096;

export const HISTORY_SIGNATURE_CHARS = Math.ceil((ML_DSA_65_SIGNATURE_BYTES * 4) / 3);
export const HISTORY_SIGNER_KEY_CHARS = Math.ceil((ML_DSA_65_PUBLIC_KEY_BYTES * 4) / 3);

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

export const historyStateKey = (deviceId: string) => `link_history:${deviceId}`;
export const historyPresignKey = (deviceId: string) => `link_history_presign:${deviceId}`;
export const historyIntentKey = (deviceId: string) => `link_history_intent:${deviceId}`;

export interface HistoryState {
  size: number;
  digest: string;
  sealedKey: string;
  records: number;
  signature: string;
  signingKeyV2: string;
  at: number;
}

export interface HistoryUploadInput {
  size: unknown;
  digest: unknown;
  sealedKey: unknown;
  records: unknown;
  signature: unknown;
  signingKeyV2: unknown;
}

export type HistoryUploadValidation =
  | {
      ok: true;
      size: number;
      digest: string;
      sealedKey: string;
      records: number;
      signature: string;
      signingKeyV2: string;
    }
  | { ok: false; error: string };

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function positiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function validateHistoryUpload(input: HistoryUploadInput): HistoryUploadValidation {
  const size = positiveInt(input.size);
  const records = positiveInt(input.records);
  if (size === null) return { ok: false, error: 'invalid_size' };
  if (records === null) return { ok: false, error: 'invalid_records' };
  if (typeof input.digest !== 'string' || !HISTORY_DIGEST_PATTERN.test(input.digest)) {
    return { ok: false, error: 'invalid_digest' };
  }
  if (
    typeof input.sealedKey !== 'string' ||
    input.sealedKey.length === 0 ||
    input.sealedKey.length > HISTORY_SEALED_KEY_MAX_CHARS ||
    !/^[A-Za-z0-9_-]+$/.test(input.sealedKey)
  ) {
    return { ok: false, error: 'invalid_sealed_key' };
  }
  if (
    typeof input.signature !== 'string' ||
    input.signature.length !== HISTORY_SIGNATURE_CHARS ||
    !BASE64URL_PATTERN.test(input.signature)
  ) {
    return { ok: false, error: 'invalid_signature' };
  }
  if (
    typeof input.signingKeyV2 !== 'string' ||
    input.signingKeyV2.length !== HISTORY_SIGNER_KEY_CHARS ||
    !BASE64URL_PATTERN.test(input.signingKeyV2)
  ) {
    return { ok: false, error: 'invalid_signing_key' };
  }
  return {
    ok: true,
    size,
    digest: input.digest,
    sealedKey: input.sealedKey,
    records,
    signature: input.signature,
    signingKeyV2: input.signingKeyV2,
  };
}

export async function markHistoryIntent(store: LinkingStore, deviceId: string): Promise<void> {
  if (!deviceId) return;
  await store.setEx(historyIntentKey(deviceId), LINK_HISTORY_INTENT_TTL_SECONDS, '1');
}

export async function hasHistoryIntent(store: LinkingStore, deviceId: string): Promise<boolean> {
  if (!deviceId) return false;
  return (await store.get(historyIntentKey(deviceId))) !== null;
}

export async function recordHistoryPresign(
  store: LinkingStore,
  sealer: LinkingSealer,
  deviceId: string,
  size: number
): Promise<void> {
  await store.setEx(
    historyPresignKey(deviceId),
    LINK_HISTORY_PRESIGN_TTL_SECONDS,
    await sealer.seal(JSON.stringify({ size, at: Date.now() }))
  );
}

export async function readHistoryPresign(
  store: LinkingStore,
  sealer: LinkingSealer,
  deviceId: string
): Promise<{ size: number; at: number } | null> {
  const raw = await sealer.open(await store.get(historyPresignKey(deviceId)));
  const obj = parseJsonObject(raw);
  const size = positiveInt(obj?.size);
  if (size === null) return null;
  const at = typeof obj?.at === 'number' ? obj.at : 0;
  return { size, at };
}

export type HistoryReadyResult =
  | { ok: true; state: HistoryState }
  | { ok: false; reason: 'invalid' | 'no_presign' | 'size_mismatch' };

// Reject a ready whose size differs from presign, or a 4 MB presign accepts a 40 MB PUT.
export async function markHistoryReady(
  store: LinkingStore,
  sealer: LinkingSealer,
  deviceId: string,
  input: HistoryUploadInput
): Promise<HistoryReadyResult> {
  const validated = validateHistoryUpload(input);
  if (!validated.ok) return { ok: false, reason: 'invalid' };

  const presign = await readHistoryPresign(store, sealer, deviceId);
  if (!presign) return { ok: false, reason: 'no_presign' };
  if (presign.size !== validated.size) return { ok: false, reason: 'size_mismatch' };

  const state: HistoryState = {
    size: validated.size,
    digest: validated.digest,
    sealedKey: validated.sealedKey,
    records: validated.records,
    signature: validated.signature,
    signingKeyV2: validated.signingKeyV2,
    at: Date.now(),
  };
  await store.setEx(
    historyStateKey(deviceId),
    LINK_HISTORY_TTL_SECONDS,
    await sealer.seal(JSON.stringify(state))
  );
  return { ok: true, state };
}

export async function readHistoryState(
  store: LinkingStore,
  sealer: LinkingSealer,
  deviceId: string
): Promise<HistoryState | null> {
  if (!deviceId) return null;
  const obj = parseJsonObject(await sealer.open(await store.get(historyStateKey(deviceId))));
  const size = positiveInt(obj?.size);
  const digest = typeof obj?.digest === 'string' ? obj.digest : '';
  const sealedKey = typeof obj?.sealedKey === 'string' ? obj.sealedKey : '';
  const records = positiveInt(obj?.records);
  const signature = typeof obj?.signature === 'string' ? obj.signature : '';
  const signingKeyV2 = typeof obj?.signingKeyV2 === 'string' ? obj.signingKeyV2 : '';
  if (
    size === null ||
    records === null ||
    !HISTORY_DIGEST_PATTERN.test(digest) ||
    !sealedKey ||
    signature.length !== HISTORY_SIGNATURE_CHARS ||
    signingKeyV2.length !== HISTORY_SIGNER_KEY_CHARS
  ) {
    return null;
  }
  const at = typeof obj?.at === 'number' ? obj.at : 0;
  return { size, digest, sealedKey, records, signature, signingKeyV2, at };
}

// consume is idempotent: a second call finds nothing and does not throw.
export async function burnHistory(
  store: LinkingStore,
  sealer: LinkingSealer,
  deviceId: string
): Promise<HistoryState | null> {
  if (!deviceId) return null;
  const state = await readHistoryState(store, sealer, deviceId);
  await store.del(historyStateKey(deviceId), historyPresignKey(deviceId), historyIntentKey(deviceId));
  return state;
}
