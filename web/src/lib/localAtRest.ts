// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import { decryptValueAtRest, encryptValueAtRest, AT_REST_PREFIX } from './keychainDb';
export async function sealLocalNumber(value: number | null | undefined): Promise<string | null> {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return await encryptValueAtRest(String(value));
}

export async function openLocalNumber(raw: number | string | null | undefined): Promise<number | null> {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string' || raw.length === 0) return null;
  if (raw.startsWith(AT_REST_PREFIX)) {
    const plain = await decryptValueAtRest(raw);
    if (!plain) return null;
    const parsed = Number(plain);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const legacy = Number(raw);
  return Number.isFinite(legacy) ? legacy : null;
}

type TextLike = string | null | undefined;

export async function sealLocalText(value: TextLike): Promise<string | null> {
  if (typeof value !== 'string' || value.length === 0) return null;
  return await encryptValueAtRest(value);
}

export async function openLocalText(raw: unknown): Promise<string | null> {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  if (!raw.startsWith(AT_REST_PREFIX)) return raw;
  return await decryptValueAtRest(raw);
}

export async function sealLocalFlag(value: boolean | null | undefined): Promise<string | null> {
  if (typeof value !== 'boolean') return null;
  return await encryptValueAtRest(value ? 'true' : 'false');
}

export async function openLocalFlag(raw: unknown): Promise<boolean | null> {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    if (!raw.startsWith(AT_REST_PREFIX)) return null;
    const plain = await decryptValueAtRest(raw);
    if (plain === 'true') return true;
    if (plain === 'false') return false;
  }
  return null;
}

export async function readLocalExpiresAt(
  raw: string | number | null | undefined,
): Promise<number | null> {
  const sealed = await openLocalNumber(raw ?? null);
  if (sealed !== null) return sealed;
  if (typeof raw === 'string' && raw.length > 0) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

export async function isExpiredMessageRow(
  row: { expiresAt?: string | number | null; autoDelete?: boolean | string | null },
  now: number,
): Promise<boolean> {
  if ((await openLocalFlag(row.autoDelete)) !== true) return false;
  const expiresAt = await readLocalExpiresAt(row.expiresAt);
  return expiresAt !== null && expiresAt <= now;
}
