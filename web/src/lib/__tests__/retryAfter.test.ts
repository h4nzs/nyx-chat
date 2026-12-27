// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'
import {
  RETRY_AFTER_DEFAULT_MS,
  parseRetryAfter,
  parseRetryAfterWithDefault
} from '@lib/retryAfter'

describe('parseRetryAfter', () => {
  it('parses delta-seconds', () => {
    expect(parseRetryAfter('120')).toBe(120_000)
    expect(parseRetryAfter(' 30 ')).toBe(30_000)
    expect(parseRetryAfter('0')).toBe(0)
  })

  it('rejects missing, negative, fractional and HTTP-date values', () => {
    expect(parseRetryAfter(null)).toBeUndefined()
    expect(parseRetryAfter(undefined)).toBeUndefined()
    expect(parseRetryAfter('-5')).toBeUndefined()
    expect(parseRetryAfter('1.5')).toBeUndefined()
    expect(parseRetryAfter('Wed, 21 Oct 2026 07:28:00 GMT')).toBeUndefined()
    expect(parseRetryAfter('abc')).toBeUndefined()
  })

  it('falls back to the default and clamps tiny values to one second', () => {
    expect(parseRetryAfterWithDefault(null)).toBe(RETRY_AFTER_DEFAULT_MS)
    expect(parseRetryAfterWithDefault('garbage', 5000)).toBe(5000)
    expect(parseRetryAfterWithDefault('0')).toBe(1000)
    expect(parseRetryAfterWithDefault('60')).toBe(60_000)
  })
})
