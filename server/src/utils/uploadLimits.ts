// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// The accepted size is signed into the presign, so R2 rejects any other body size.

export const ENCRYPTION_OVERHEAD_BYTES = 1024;

const MB = 1024 * 1024;

export type UploadFolder = 'avatars' | 'attachments' | 'groups' | 'misc' | 'burner';

export interface UploadPolicy {
  baseMaxBytes: number;
  allowedMaxBytes: number;
}

export function resolveUploadPolicy (
  folder: UploadFolder,
  subscriptionTier: string | null | undefined
): UploadPolicy {
  const baseMaxBytes =
    folder === 'burner'
      ? 50 * MB
      : folder === 'avatars' || folder === 'groups'
        ? 5 * MB
        : subscriptionTier === 'SUBSCRIBER'
          ? 500 * MB
          : 100 * MB;

  return { baseMaxBytes, allowedMaxBytes: baseMaxBytes + ENCRYPTION_OVERHEAD_BYTES };
}

export type UploadSizeVerdict =
  | { ok: true; size: number; maxMB: number }
  | { ok: false; error: 'FILE_SIZE_REQUIRED' | 'FILE_TOO_LARGE'; maxMB: number };

export function validateUploadSize (rawSize: unknown, policy: UploadPolicy): UploadSizeVerdict {
  const maxMB = Math.round(policy.baseMaxBytes / MB);
  const size = typeof rawSize === 'string' ? Number(rawSize) : rawSize;

  if (typeof size !== 'number' || !Number.isInteger(size) || size <= 0) {
    return { ok: false, error: 'FILE_SIZE_REQUIRED', maxMB };
  }
  if (size > policy.allowedMaxBytes) {
    return { ok: false, error: 'FILE_TOO_LARGE', maxMB };
  }
  return { ok: true, size, maxMB };
}


export const UPLOAD_URL_TTL_MIN_SECONDS = 60;
export const UPLOAD_URL_TTL_MAX_SECONDS = 15 * 60;
export const UPLOAD_URL_TTL_DEFAULT_SECONDS = 5 * 60;
export const UPLOAD_RETENTION_MAX_SECONDS = 30 * 24 * 60 * 60;

export const BURNER_ATTACHMENT_RETENTION_SECONDS = 7 * 24 * 60 * 60;

function parseSeconds (raw: unknown): number | null {
  const parsed = typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
}

export function clampUploadUrlTtl (raw: unknown, fallbackSeconds = UPLOAD_URL_TTL_DEFAULT_SECONDS): number {
  const parsed = parseSeconds(raw);
  if (parsed === null) return fallbackSeconds;
  return Math.min(Math.max(parsed, UPLOAD_URL_TTL_MIN_SECONDS), UPLOAD_URL_TTL_MAX_SECONDS);
}

// 0 or invalid retention means permanent; purge deletes it, not the bucket lifecycle.
export function clampFileRetentionSeconds (raw: unknown, fallbackSeconds = 0): number {
  const parsed = parseSeconds(raw);
  if (parsed === null || parsed <= 0) return fallbackSeconds;
  return Math.min(parsed, UPLOAD_RETENTION_MAX_SECONDS);
}

// Object ownership is proved by an HMAC token, not by the key shape.

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

export type ObjectFolder = 'avatars' | 'attachments' | 'groups' | 'misc' | 'burner';

const OBJECT_KEY_PATTERN =
  /^(avatars|attachments|groups|misc|burner)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function buildObjectKey (folder: ObjectFolder, id: string = randomUUID()): string {
  return `${folder}/${id}`;
}

export function isValidObjectKey (key: unknown): key is string {
  return typeof key === 'string' && key.length <= 255 && OBJECT_KEY_PATTERN.test(key);
}

export function objectKeyToken (userId: string, key: string, secret: string): string {
  return createHmac('sha256', secret)
    .update(`nyx-r2-key-v1\n${userId}\n${key}`)
    .digest('base64url');
}

export function verifyObjectKeyToken (
  userId: unknown,
  key: unknown,
  token: unknown,
  secret: string
): boolean {
  if (typeof userId !== 'string' || userId.length === 0) return false;
  if (!isValidObjectKey(key)) return false;
  if (typeof token !== 'string' || token.length === 0) return false;
  const expected = Buffer.from(objectKeyToken(userId, key, secret));
  const given = Buffer.from(token);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
