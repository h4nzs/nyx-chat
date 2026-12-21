// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect } from 'vitest'
import { sanitizeDisplayFilename } from '../fileUtils'

describe('sanitizeDisplayFilename', () => {
  it('strips bidi overrides and isolates that can mask the extension', () => {
    expect(sanitizeDisplayFilename('invoice\u202Egnp.exe')).toBe('invoicegnp.exe')
    expect(sanitizeDisplayFilename('\u2066photo\u2069.jpg')).toBe('photo.jpg')
    expect(sanitizeDisplayFilename('\u200Freport.pdf')).toBe('report.pdf')
  })

  it('strips control, zero-width, separator and tag characters', () => {
    expect(sanitizeDisplayFilename('a\u0000b\u0007c\nd\u007Fe.txt')).toBe('abcde.txt')
    expect(sanitizeDisplayFilename('zero\u200Bwidth\uFEFF.EXE')).toBe('zerowidth.EXE')
    expect(sanitizeDisplayFilename('soft\u00ADhyphen.pdf')).toBe('softhyphen.pdf')
    expect(sanitizeDisplayFilename('tag\udb40\udc41name.txt')).toBe('tagname.txt')
  })

  it('keeps ordinary unicode names, replaces path separators, and normalizes whitespace', () => {
    expect(sanitizeDisplayFilename('  laporan  keuangan — 🐈.pdf  ')).toBe(
      'laporan keuangan — 🐈.pdf'
    )
    expect(sanitizeDisplayFilename('..\\secret/clip.mp4')).toBe('_secret_clip.mp4')
    expect(sanitizeDisplayFilename('...hidden.mp4')).toBe('hidden.mp4')
    expect(sanitizeDisplayFilename('trailing. . ')).toBe('trailing')
  })

  it('never returns an empty or overlong name', () => {
    expect(sanitizeDisplayFilename('\u202E\u0000\u200B')).toBe('file')
    expect(sanitizeDisplayFilename('')).toBe('file')
    const long = sanitizeDisplayFilename(`${'a'.repeat(300)}.mp4`)
    expect(Array.from(long).length).toBe(200)
  })
})
