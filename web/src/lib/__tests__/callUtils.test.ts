// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect } from 'vitest'
import { ICE_CACHE_MAX_MS, computeIceCacheExpiry } from '../callIceCache'
import { formatCallDuration, shouldAcceptCallKey } from '../callUtils'

describe('computeIceCacheExpiry', () => {
  it('caps the cache at the maximum window when no expiry is given', () => {
    const now = 1_000_000
    expect(computeIceCacheExpiry(undefined, now)).toBe(now + ICE_CACHE_MAX_MS)
  })

  it('never outlives a short TURN credential TTL', () => {
    const now = 1_700_000_000_000
    const expiresAtSeconds = Math.floor(now / 1000) + 600
    expect(computeIceCacheExpiry(expiresAtSeconds, now)).toBe(expiresAtSeconds * 1000 - 60_000)
  })

  it('clamps a far expiry to the max window', () => {
    const now = 1_700_000_000_000
    const expiresAtSeconds = Math.floor(now / 1000) + 86_400
    expect(computeIceCacheExpiry(expiresAtSeconds, now)).toBe(now + ICE_CACHE_MAX_MS)
  })
})

describe('shouldAcceptCallKey', () => {
  it('accepts a key while idle or when no key is set', () => {
    expect(shouldAcceptCallKey('idle', 'old', 'new')).toBe(true)
    expect(shouldAcceptCallKey('connected', null, 'new')).toBe(true)
    expect(shouldAcceptCallKey('connected', 'same', 'same')).toBe(true)
  })

  it('rejects a stale key during an active call', () => {
    expect(shouldAcceptCallKey('connected', 'current', 'old')).toBe(false)
  })
})

describe('formatCallDuration', () => {
  it('formats minutes and hours', () => {
    expect(formatCallDuration(0)).toBe('00:00')
    expect(formatCallDuration(65)).toBe('01:05')
    expect(formatCallDuration(3_723)).toBe('1:02:03')
    expect(formatCallDuration(Number.NaN)).toBe('00:00')
  })
})
