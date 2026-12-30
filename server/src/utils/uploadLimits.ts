// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { maxEncryptedFileSize } from '@nyx/shared'

// The accepted size is signed into the presign, so R2 rejects any other body size.

const MB = 1024 * 1024

export type UploadFolder = 'avatars' | 'attachments' | 'groups' | 'stories' | 'misc' | 'burner'

export interface UploadPolicy {
  baseMaxBytes: number
  allowedMaxBytes: number
}

export const STORY_MAX_MEDIA_BYTES = 50 * MB

export function resolveUploadPolicy(folder: UploadFolder): UploadPolicy {
  const baseMaxBytes =
    folder === 'burner' || folder === 'stories'
      ? STORY_MAX_MEDIA_BYTES
      : folder === 'avatars' || folder === 'groups'
        ? 5 * MB
        : 500 * MB

  // Padding plus secretstream framing grows the ciphertext past the plaintext cap.
  return { baseMaxBytes, allowedMaxBytes: maxEncryptedFileSize(baseMaxBytes) }
}

export type UploadSizeVerdict =
  | { ok: true; size: number; maxMB: number }
  | { ok: false; error: 'FILE_SIZE_REQUIRED' | 'FILE_TOO_LARGE'; maxMB: number }

export function validateUploadSize(rawSize: unknown, policy: UploadPolicy): UploadSizeVerdict {
  const maxMB = Math.round(policy.baseMaxBytes / MB)
  const size = typeof rawSize === 'string' ? Number(rawSize) : rawSize

  if (typeof size !== 'number' || !Number.isInteger(size) || size <= 0) {
    return { ok: false, error: 'FILE_SIZE_REQUIRED', maxMB }
  }
  if (size > policy.allowedMaxBytes) {
    return { ok: false, error: 'FILE_TOO_LARGE', maxMB }
  }
  return { ok: true, size, maxMB }
}

export function normalizeUploadFolder(folder: unknown): UploadFolder {
  if (
    folder === 'avatars' ||
    folder === 'attachments' ||
    folder === 'groups' ||
    folder === 'stories'
  )
    return folder
  return 'misc'
}

export const UPLOAD_URL_TTL_MIN_SECONDS = 60
export const UPLOAD_URL_TTL_MAX_SECONDS = 15 * 60
export const UPLOAD_URL_TTL_DEFAULT_SECONDS = 5 * 60
export const UPLOAD_RETENTION_MAX_SECONDS = 30 * 24 * 60 * 60
export const BURNER_ATTACHMENT_RETENTION_SECONDS = 7 * 24 * 60 * 60
export const PENDING_UPLOAD_TTL_SECONDS = 7 * 24 * 60 * 60

export const MULTIPART_PART_SIZE_BYTES = 8 * MB
export const MULTIPART_MAX_PARTS = 10_000

function parseSeconds(raw: unknown): number | null {
  const parsed = typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10)
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null
}

export function clampUploadUrlTtl(
  raw: unknown,
  fallbackSeconds = UPLOAD_URL_TTL_DEFAULT_SECONDS
): number {
  const parsed = parseSeconds(raw)
  if (parsed === null) return fallbackSeconds
  return Math.min(Math.max(parsed, UPLOAD_URL_TTL_MIN_SECONDS), UPLOAD_URL_TTL_MAX_SECONDS)
}

// 0 or invalid retention means permanent; purge deletes it, not the bucket lifecycle.
export function clampFileRetentionSeconds(raw: unknown, fallbackSeconds = 0): number {
  const parsed = parseSeconds(raw)
  if (parsed === null || parsed <= 0) return fallbackSeconds
  return Math.min(parsed, UPLOAD_RETENTION_MAX_SECONDS)
}

export function finalUploadDeleteAt(retentionSeconds: number, now: Date = new Date()): Date | null {
  if (retentionSeconds <= 0) return null
  return new Date(now.getTime() + retentionSeconds * 1000)
}

export function pendingUploadDeleteAt(now: Date = new Date()): Date {
  return new Date(now.getTime() + PENDING_UPLOAD_TTL_SECONDS * 1000)
}

export function multipartPartCount(fileSize: number, partSize: number): number {
  return Math.max(1, Math.ceil(fileSize / partSize))
}

export function expectedMultipartPartSize(
  fileSize: number,
  partSize: number,
  partNumber: number
): number | null {
  const count = multipartPartCount(fileSize, partSize)
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > count) return null
  if (partNumber < count) return partSize
  return fileSize - partSize * (count - 1)
}

// Object ownership is proved by an HMAC token, not by the key shape.
export type ObjectFolder = 'avatars' | 'attachments' | 'groups' | 'stories' | 'misc' | 'burner'

const OBJECT_KEY_PATTERN =
  /^(avatars|attachments|groups|stories|misc|burner)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function buildObjectKey(folder: ObjectFolder, id: string = randomUUID()): string {
  return `${folder}/${id}`
}

export function isValidObjectKey(key: unknown): key is string {
  return typeof key === 'string' && key.length <= 255 && OBJECT_KEY_PATTERN.test(key)
}

export function objectKeyToken(userId: string, key: string, secret: string): string {
  return createHmac('sha256', secret).update(`nyx-r2-key-v1\n${userId}\n${key}`).digest('base64url')
}

export function verifyObjectKeyToken(
  userId: unknown,
  key: unknown,
  token: unknown,
  secret: string
): boolean {
  if (typeof userId !== 'string' || userId.length === 0) return false
  if (!isValidObjectKey(key)) return false
  if (typeof token !== 'string' || token.length === 0) return false
  const expected = Buffer.from(objectKeyToken(userId, key, secret))
  const given = Buffer.from(token)
  return expected.length === given.length && timingSafeEqual(expected, given)
}

export interface MultipartSession {
  ownerId?: string
  burnerRoomId?: string
  key: string
  uploadId: string
  fileSize: number
  partSize: number
  checksum: string
  fileRetention: number
  folder: UploadFolder
}

const CHECKSUM_PATTERN = /^[0-9a-f]{64}$/

export function signMultipartSession(session: MultipartSession, secret: string): string {
  const payload = Buffer.from(JSON.stringify({ v: 1, kind: 'multipart', ...session })).toString(
    'base64url'
  )
  const signature = createHmac('sha256', secret)
    .update(`nyx-r2-multipart-v1\n${payload}`)
    .digest('base64url')
  return `${payload}.${signature}`
}

export function verifyMultipartSession(token: unknown, secret: string): MultipartSession | null {
  if (typeof token !== 'string' || token.length > 4096) return null
  const dot = token.indexOf('.')
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null
  const payload = token.slice(0, dot)
  const given = token.slice(dot + 1)
  if (!payload || !given) return null
  const expected = createHmac('sha256', secret)
    .update(`nyx-r2-multipart-v1\n${payload}`)
    .digest('base64url')
  const givenBuffer = Buffer.from(given)
  const expectedBuffer = Buffer.from(expected)
  if (
    givenBuffer.length !== expectedBuffer.length ||
    !timingSafeEqual(givenBuffer, expectedBuffer)
  ) {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const data = parsed as Record<string, unknown>
  if (data.v !== 1 || data.kind !== 'multipart') return null
  if (!isValidObjectKey(data.key)) return null
  if (
    typeof data.uploadId !== 'string' ||
    data.uploadId.length === 0 ||
    data.uploadId.length > 1024
  )
    return null
  if (typeof data.fileSize !== 'number' || !Number.isInteger(data.fileSize) || data.fileSize <= 0)
    return null
  if (
    typeof data.partSize !== 'number' ||
    !Number.isInteger(data.partSize) ||
    data.partSize <= 0 ||
    data.fileSize > data.partSize * MULTIPART_MAX_PARTS
  )
    return null
  if (typeof data.checksum !== 'string' || !CHECKSUM_PATTERN.test(data.checksum)) return null
  if (
    typeof data.fileRetention !== 'number' ||
    !Number.isInteger(data.fileRetention) ||
    data.fileRetention < 0 ||
    data.fileRetention > UPLOAD_RETENTION_MAX_SECONDS
  )
    return null
  if (
    data.folder !== 'avatars' &&
    data.folder !== 'attachments' &&
    data.folder !== 'groups' &&
    data.folder !== 'stories' &&
    data.folder !== 'misc' &&
    data.folder !== 'burner'
  )
    return null
  const hasOwner = typeof data.ownerId === 'string' && data.ownerId.length > 0
  const hasBurner = typeof data.burnerRoomId === 'string' && data.burnerRoomId.length > 0
  if (hasOwner === hasBurner) return null
  return {
    ...(hasOwner ? { ownerId: data.ownerId as string } : {}),
    ...(hasBurner ? { burnerRoomId: data.burnerRoomId as string } : {}),
    key: data.key,
    uploadId: data.uploadId,
    fileSize: data.fileSize,
    partSize: data.partSize,
    checksum: data.checksum,
    fileRetention: data.fileRetention,
    folder: data.folder
  }
}
