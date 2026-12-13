// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import { decryptValueAtRest, encryptValueAtRest } from './keychainDb';

export type PrivacyRoundTripLayer = 'ohttp' | 'oprf' | 'pir';

export type PrivacyRoundTrips = Partial<Record<PrivacyRoundTripLayer, number>>;

const KEY_PREFIX = 'privacy:rt:';

const LAYERS: readonly PrivacyRoundTripLayer[] = ['ohttp', 'oprf', 'pir'];

export const EVIDENCE_WRITE_INTERVAL_MS = 5 * 60 * 1000;

let memory: PrivacyRoundTrips = {};

export function evidenceDue(previous: number | undefined, now: number): boolean {
  return previous === undefined || now - previous >= EVIDENCE_WRITE_INTERVAL_MS;
}

async function openKv() {
  const { getKvStore } = await import('./storage/appKv');
  return getKvStore();
}

export async function recordPrivacyRoundTrip(
  layer: PrivacyRoundTripLayer,
  now: number = Date.now()
): Promise<void> {
  if (!evidenceDue(memory[layer], now)) return;
  memory = { ...memory, [layer]: now };

  try {
    const sealed = await encryptValueAtRest(new Date(now).toISOString());
    const kv = await openKv();
    await kv.put({ key: `${KEY_PREFIX}${layer}`, value: sealed });
  } catch {
  }
}

export async function loadPrivacyRoundTrips(): Promise<PrivacyRoundTrips> {
  const out: PrivacyRoundTrips = { ...memory };

  let kv: Awaited<ReturnType<typeof openKv>>;
  try {
    kv = await openKv();
  } catch {
    return out;
  }

  for (const layer of LAYERS) {
    try {
      const sealed = await kv.get<string>(`${KEY_PREFIX}${layer}`);
      if (typeof sealed !== 'string') continue;
      const plain = await decryptValueAtRest(sealed);
      if (plain === null) continue;
      const parsed = Date.parse(plain);
      if (!Number.isFinite(parsed)) continue;
      const current = out[layer];
      if (current === undefined || parsed > current) out[layer] = parsed;
    } catch {
    }
  }

  return out;
}

export async function clearPrivacyEvidence(): Promise<void> {
  memory = {};
  try {
    const kv = await openKv();
    await kv.deleteByPrefix(KEY_PREFIX);
  } catch {
  }
}

export function _resetPrivacyEvidenceForTests(): void {
  memory = {};
}
