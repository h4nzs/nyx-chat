// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { LIMITS } from '@nyx/shared'

export const DEFAULT_FILE_MIME_TYPE = 'application/octet-stream'
export const AUTO_DECRYPT_MAX_BYTES = 10 * 1024 * 1024

// RFC 6838 restricted-name tokens. Parameters are stripped before validation.
const MIME_TOKEN = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/

const MIME_ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'audio/wave': 'audio/wav',
  'audio/x-wav': 'audio/wav'
}

// Only these types may be rendered inline. Unknown or active types become a download.
const INLINE_SAFE_MIME_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  'image/avif',
  'image/bmp',
  'video/mp4',
  'video/webm',
  'video/ogg',
  'video/quicktime',
  'audio/mpeg',
  'audio/wav',
  'audio/ogg',
  'audio/webm',
  'audio/mp4'
])

const MIME_BY_EXTENSION: Record<string, string> = {
  pdf: 'application/pdf',
  svg: 'image/svg+xml',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4'
}

export function normalizeFileMimeType(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_FILE_MIME_TYPE
  const base = raw.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (!base || base.length > 127 || !MIME_TOKEN.test(base)) return DEFAULT_FILE_MIME_TYPE
  if (base === DEFAULT_FILE_MIME_TYPE) return DEFAULT_FILE_MIME_TYPE
  const canonical = MIME_ALIASES[base] ?? base
  return INLINE_SAFE_MIME_TYPES.has(canonical) ? canonical : DEFAULT_FILE_MIME_TYPE
}

export function inferFileMimeTypeFromName(name: unknown): string {
  if (typeof name !== 'string' || name.length === 0) return DEFAULT_FILE_MIME_TYPE
  const clean = name.split(/[?#]/, 1)[0] ?? name
  const dot = clean.lastIndexOf('.')
  if (dot < 0) return DEFAULT_FILE_MIME_TYPE
  const ext = clean.slice(dot + 1).toLowerCase()
  const mime = MIME_BY_EXTENSION[ext]
  return mime && INLINE_SAFE_MIME_TYPES.has(mime) ? mime : DEFAULT_FILE_MIME_TYPE
}

// Missing MIME (older messages) falls back to a known extension; an invalid supplied MIME
// becomes octet-stream so a sender cannot talk the UI into inline rendering.
export function resolveFileMimeType(raw: unknown, fileName?: unknown): string {
  if (typeof raw === 'string' && raw.trim().length > 0) return normalizeFileMimeType(raw)
  return inferFileMimeTypeFromName(fileName)
}

function hasControlChars(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

export function isSafeAttachmentUrl(raw: unknown): boolean {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return false
  if (hasControlChars(raw)) return false
  if (raw.startsWith('/')) return !raw.startsWith('//')
  return raw.startsWith('https://') || raw.startsWith('http://')
}

export function isSafeMetadataSize(raw: unknown): raw is number {
  return (
    typeof raw === 'number' &&
    Number.isSafeInteger(raw) &&
    raw >= 0 &&
    raw <= LIMITS.FILE_UPLOAD.FREE
  )
}
