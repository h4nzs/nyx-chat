// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
import { createHmac } from 'node:crypto';

import { backupSizeLimit, clampBackupUrlTtl } from './backupObject.js';


export const LINK_HISTORY_OBJECT_PREFIX = 'link-history/';

export const LINK_HISTORY_FILE_EXTENSION = 'nyxhist';

const LINK_HISTORY_KEY_LABEL = 'nyx:link-history:';

export const LINK_HISTORY_MIN_BYTES = 64;

export const LINK_HISTORY_SANDBOX_MAX_BYTES = 25 * 1024 * 1024;

// HMAC(secret, deviceId) key: deterministic, no deviceId in the name, not derivable without the secret.
export function deriveLinkHistoryObjectKey(secret: string, deviceId: string): string {
  if (!secret) throw new Error('Rahasia kunci arsip riwayat kosong (BACKUP_KEY_SECRET/JWT_SECRET)');
  if (!deviceId) throw new Error('deviceId kosong');
  const digest = createHmac('sha256', secret).update(`${LINK_HISTORY_KEY_LABEL}${deviceId}`).digest('hex');
  return `${LINK_HISTORY_OBJECT_PREFIX}${digest}.${LINK_HISTORY_FILE_EXTENSION}`;
}

export function historySizeLimit(account: {
  tier: string | null | undefined;
  verified: boolean;
}): number {
  const tierLimit = backupSizeLimit(account.tier);
  return account.verified ? tierLimit : Math.min(LINK_HISTORY_SANDBOX_MAX_BYTES, tierLimit);
}

// HEAD the object before ready: a presign binds only the PUT made with that URL.
export type HistoryObjectCheck =
  | { ok: true }
  | { ok: false; status: number; error: string };

export function checkHistoryObject(
  head: { contentLength: number } | null,
  expectedSize: number
): HistoryObjectCheck {
  if (!head) {
    return { ok: false, status: 409, error: 'HISTORY_OBJECT_MISSING' };
  }
  if (head.contentLength !== expectedSize) {
    return { ok: false, status: 409, error: 'HISTORY_OBJECT_SIZE_MISMATCH' };
  }
  return { ok: true };
}

export type HistoryPresignDecision =
  | { ok: true; size: number; urlTtl: number }
  | { ok: false; status: number; error: string };

export function validateHistorySize(
  rawSize: unknown,
  rawTtl: unknown,
  account: { tier: string | null | undefined; verified: boolean }
): HistoryPresignDecision {
  const size = typeof rawSize === 'number' ? rawSize : Number.parseInt(String(rawSize ?? ''), 10);
  if (!Number.isSafeInteger(size) || size < LINK_HISTORY_MIN_BYTES) {
    return { ok: false, status: 400, error: 'Missing or invalid history size' };
  }
  const limit = historySizeLimit(account);
  if (size > limit) {
    const limitMB = Math.floor(limit / (1024 * 1024));
    return {
      ok: false,
      status: 400,
      error: `History archive too large. Maximum size for your plan is ${limitMB} MB.`,
    };
  }
  return { ok: true, size, urlTtl: clampBackupUrlTtl(rawTtl) };
}
