// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
import { createHmac } from 'node:crypto'

export const BACKUP_OBJECT_PREFIX = 'backups/'

export const BACKUP_FILE_EXTENSION = 'nyxbak'

const BACKUP_KEY_LABEL = 'nyx:backup:'

export const BACKUP_FREE_MAX_BYTES = 100 * 1024 * 1024

export const BACKUP_SUBSCRIBER_MAX_BYTES = 500 * 1024 * 1024

export const BACKUP_DEFAULT_URL_TTL = 300

export const BACKUP_MIN_URL_TTL = 30
export const BACKUP_MAX_URL_TTL = 900

export function deriveBackupObjectKey(secret: string, userId: string): string {
  if (!secret) throw new Error('Rahasia kunci backup kosong (BACKUP_KEY_SECRET/JWT_SECRET)')
  if (!userId) throw new Error('userId kosong')
  const digest = createHmac('sha256', secret).update(`${BACKUP_KEY_LABEL}${userId}`).digest('hex')
  return `${BACKUP_OBJECT_PREFIX}${digest}.${BACKUP_FILE_EXTENSION}`
}

export function backupSizeLimit(tier: string | null | undefined): number {
  return tier === 'SUBSCRIBER' ? BACKUP_SUBSCRIBER_MAX_BYTES : BACKUP_FREE_MAX_BYTES
}

export function clampBackupUrlTtl(raw: unknown): number {
  const parsed = typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10)
  if (!Number.isFinite(parsed)) return BACKUP_DEFAULT_URL_TTL
  return Math.min(BACKUP_MAX_URL_TTL, Math.max(BACKUP_MIN_URL_TTL, Math.trunc(parsed)))
}

export type BackupPresignDecision =
  | { ok: true; size: number; urlTtl: number }
  | { ok: false; status: number; error: string }

export function validateBackupUpload(
  rawSize: unknown,
  rawTtl: unknown,
  tier: string | null | undefined
): BackupPresignDecision {
  const size = typeof rawSize === 'number' ? rawSize : Number.parseInt(String(rawSize ?? ''), 10)
  if (!Number.isFinite(size) || size <= 0) {
    return { ok: false, status: 400, error: 'Missing or invalid backup size' }
  }
  const limit = backupSizeLimit(tier)
  if (size > limit) {
    const limitMB = Math.floor(limit / (1024 * 1024))
    return { ok: false, status: 400, error: `Backup too large. Maximum size for your plan is ${limitMB} MB.` }
  }
  return { ok: true, size: Math.trunc(size), urlTtl: clampBackupUrlTtl(rawTtl) }
}
