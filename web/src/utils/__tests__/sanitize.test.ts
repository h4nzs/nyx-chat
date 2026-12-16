// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect } from 'vitest'
import { sanitizeText, sanitizeHtml, sanitizeErrorLog } from '../sanitize'

describe('sanitizeText', () => {
  it('strips all HTML tags', () => {
    expect(sanitizeText('<script>alert(1)</script>hello')).not.toContain('<script>')
    expect(sanitizeText('<b>bold</b> text')).not.toContain('<b>')
  })
  it('null/undefined → string empty', () => {
    expect(sanitizeText(null)).toBe('')
    expect(sanitizeText(undefined)).toBe('')
  })
  it('non-string dikonversi', () => {
    expect(sanitizeText(123)).toBe('123')
  })
})

describe('sanitizeHtml alias', () => {
  it('same as sanitizeText', () => {
    expect(sanitizeHtml('<i>x</i>')).toBe(sanitizeText('<i>x</i>'))
  })
})

describe('sanitizeErrorLog (anti kebocoran secret)', () => {
  it('redacts a JSON object', () => {
    const out = sanitizeErrorLog('failed {"ciphertext":"secret-long"}')
    expect(out).not.toContain('secret-long')
    expect(out).toContain('[REDACTED_OBJECT]')
  })
  it('redacts long base64/hex strings', () => {
    const b64 = 'a'.repeat(64)
    const out = sanitizeErrorLog(`key: ${b64}`)
    expect(out).not.toContain(b64)
    expect(out).toContain('[REDACTED_KEY_OR_B64]')
  })
  it('truncates output > 200 characters', () => {
    const out = sanitizeErrorLog('ab '.repeat(200))
    expect(out.length).toBeLessThanOrEqual(215)
    expect(out).toContain('[TRUNCATED]')
  })
  it('error empty → Unknown Error', () => {
    expect(sanitizeErrorLog(null)).toBe('Unknown Error')
  })
})
