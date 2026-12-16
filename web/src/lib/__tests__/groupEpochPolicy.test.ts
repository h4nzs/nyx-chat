// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'
import {
  GROUP_EPOCH_MAX_AGE_MS,
  GROUP_EPOCH_MAX_MESSAGES,
  decideEpochRotation
} from '@lib/groupEpochPolicy'

const NOW = Date.parse('2026-10-24T12:00:00.000Z')

describe('decideEpochRotation', () => {
  it('a new era is not rotated', () => {
    expect(
      decideEpochRotation({
        now: NOW,
        server: { rotatedAt: NOW - 60_000, createdAt: NOW - 3_600_000, messageSeq: 10 },
        local: { rotatedAt: NOW - 60_000, messageSeq: 5 }
      })
    ).toEqual({ rotate: false, reason: 'fresh' })
  })

  it('age past 24 hours → rotation (reason age)', () => {
    expect(
      decideEpochRotation({
        now: NOW,
        server: { rotatedAt: NOW - GROUP_EPOCH_MAX_AGE_MS - 1, messageSeq: 3 },
        local: { rotatedAt: NOW - GROUP_EPOCH_MAX_AGE_MS - 1, messageSeq: 1 }
      })
    ).toEqual({ rotate: true, reason: 'age' })
  })

  it('500 messages since baseline → rotate (reason messages), even if young', () => {
    expect(
      decideEpochRotation({
        now: NOW,
        server: { rotatedAt: NOW - 60_000, messageSeq: 620 },
        local: { rotatedAt: NOW - 60_000, messageSeq: 120 }
      })
    ).toEqual({ rotate: true, reason: 'messages' })
  })

  it('a newer local record holds rotation even if the server clock is older', () => {
    expect(
      decideEpochRotation({
        now: NOW,
        server: { rotatedAt: null, createdAt: NOW - 5 * GROUP_EPOCH_MAX_AGE_MS, messageSeq: 50 },
        local: { rotatedAt: NOW - 10_000, messageSeq: 45 }
      })
    ).toEqual({ rotate: false, reason: 'fresh' })
  })

  it('no age data at all → no rotation (fallback now)', () => {
    expect(decideEpochRotation({ now: NOW, server: { messageSeq: 0 } })).toEqual({
      rotate: false,
      reason: 'fresh'
    })
  })

  it('createdAt is used as the anchor when no rotation has happened yet', () => {
    expect(
      decideEpochRotation({
        now: NOW,
        server: { createdAt: NOW - 2_000, rotatedAt: null, messageSeq: 10 },
        local: null
      })
    ).toEqual({ rotate: false, reason: 'fresh' })

    expect(
      decideEpochRotation({
        now: NOW,
        server: { createdAt: NOW - GROUP_EPOCH_MAX_AGE_MS - 5, rotatedAt: null, messageSeq: 10 }
      })
    ).toEqual({ rotate: true, reason: 'age' })
  })

  it('thresholds can be overridden (used by special tests/deploys)', () => {
    expect(
      decideEpochRotation({
        now: NOW,
        server: { rotatedAt: NOW - 1_000, messageSeq: 4 },
        local: { rotatedAt: NOW - 1_000, messageSeq: 1 },
        maxAgeMs: 500,
        maxMessages: 3
      })
    ).toEqual({ rotate: true, reason: 'messages' })
  })

  it('defaults match the documented numbers (24 h / 500 messages)', () => {
    expect(GROUP_EPOCH_MAX_AGE_MS).toBe(24 * 60 * 60 * 1000)
    expect(GROUP_EPOCH_MAX_MESSAGES).toBe(500)
  })
})
