// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

function getExtension(filename: string): string {
  if (!filename) return ''
  const clean = filename.split('?')[0]?.split('#')[0]
  if (!clean) return ''
  return clean.slice(((clean.lastIndexOf('.') - 1) >>> 0) + 2).toLowerCase()
}

export function isImageFile(filename: string): boolean {
  const ext = getExtension(filename)
  return ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg'].includes(ext)
}

export function isVideoFile(filename: string): boolean {
  const ext = getExtension(filename)
  return ['mp4', 'webm', 'ogg'].includes(ext)
}

export function isAudioFile(filename: string): boolean {
  const ext = getExtension(filename)
  return ['mp3', 'wav', 'ogg'].includes(ext)
}

// Bidi overrides/isolates (U+061C, U+200E-U+200F, U+202A-U+202E, U+2066-U+2069),
// C0/C1 controls, zero-width/soft-hyphen chars, line separators, tag chars, and
// lone surrogates. Filter by code point so oxlint's no-control-regex stays clean.
function isBidiOrControl(codePoint: number): boolean {
  return (
    codePoint <= 0x1f ||
    (codePoint >= 0x7f && codePoint <= 0x9f) ||
    codePoint === 0x061c ||
    codePoint === 0x00ad ||
    (codePoint >= 0x200b && codePoint <= 0x200f) ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    codePoint === 0x2028 ||
    codePoint === 0x2029 ||
    codePoint === 0x2060 ||
    (codePoint >= 0x2066 && codePoint <= 0x2069) ||
    codePoint === 0xfeff ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff) ||
    (codePoint >= 0xe0000 && codePoint <= 0xe007f)
  )
}

/** Strip bidi overrides and control characters from a filename shown in the UI. */
export function sanitizeDisplayFilename(name: string): string {
  let withoutInvisible = ''
  for (const char of name ?? '') {
    const codePoint = char.codePointAt(0)
    if (codePoint === undefined || isBidiOrControl(codePoint)) continue
    withoutInvisible += char
  }
  let cleaned = withoutInvisible
    .replace(/[\\/]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[. ]+$/g, '')
  const chars = Array.from(cleaned)
  if (chars.length > 200) cleaned = chars.slice(0, 200).join('')
  return cleaned || 'file'
}
