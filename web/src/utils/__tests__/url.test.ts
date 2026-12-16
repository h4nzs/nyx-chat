// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect } from 'vitest'
import { toAbsoluteUrl, urlBase64ToUint8Array } from '../url'

describe('toAbsoluteUrl', () => {
  it('path empty → undefined', () => {
    expect(toAbsoluteUrl(null)).toBeUndefined()
    expect(toAbsoluteUrl(undefined)).toBeUndefined()
    expect(toAbsoluteUrl('')).toBeUndefined()
  })
  it('absolute URL and blob are passed through unchanged', () => {
    expect(toAbsoluteUrl('https://x.example/y')).toBe('https://x.example/y')
    expect(toAbsoluteUrl('blob:abc123')).toBe('blob:abc123')
  })
  it('server-relative paths are passed through (proxied by nginx)', () => {
    expect(toAbsoluteUrl('/uploads/avatars/a.png')).toBe('/uploads/avatars/a.png')
  })
})

describe('urlBase64ToUint8Array', () => {
  it('decodes base64url (no padding) to the right bytes', () => {
    const bytes = urlBase64ToUint8Array('aGVsbG8')
    expect(new TextDecoder().decode(bytes)).toBe('hello')
  })
  it('handles existing padding', () => {
    const bytes = urlBase64ToUint8Array('aGVsbG8=')
    expect(new TextDecoder().decode(bytes)).toBe('hello')
  })
  it('handles - and _ characters', () => {
    const bytes = urlBase64ToUint8Array('-_8')
    expect(bytes).toEqual(new Uint8Array([0xfb, 0xff]))
  })
})
