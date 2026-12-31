// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'
import {
  applyPinEntry,
  buildPinMessagePayload,
  buildUnpinMessagePayload,
  clampPinnedEntries,
  findActivePin,
  isPinExpired,
  isValidPinDurationSeconds,
  MAX_PIN_DURATION_SECONDS,
  MAX_PINNED_MESSAGES,
  normalizePinnedEntriesByConversation,
  parsePinMessagePayload,
  parseUnpinMessagePayload,
  PIN_DURATION_24_HOURS,
  PIN_DURATION_7_DAYS,
  pinExpiresAt,
  removePinEntry
} from '../pinnedMessages'

const entry = (
  messageId: string,
  pinnedAt: number,
  extra: Partial<Parameters<typeof applyPinEntry>[1]> = {}
) => ({
  messageId,
  pinnedAt,
  pinnedBy: 'user-1',
  expiresAt: null,
  ...extra
})

describe('pinned message payloads', () => {
  it('round-trips pin and unpin control payloads', () => {
    const content = buildPinMessagePayload('m1', 1_700_000_000_000, PIN_DURATION_7_DAYS)
    expect(parsePinMessagePayload(content)).toEqual({
      type: 'pin_message',
      targetMessageId: 'm1',
      pinnedAt: 1_700_000_000_000,
      pinDurationSeconds: PIN_DURATION_7_DAYS
    })
    expect(parseUnpinMessagePayload(buildUnpinMessagePayload('m1'))).toEqual({
      type: 'unpin_message',
      targetMessageId: 'm1'
    })
  })

  it('accepts forever pins and rejects malformed or unbounded durations', () => {
    expect(isValidPinDurationSeconds(null)).toBe(true)
    expect(isValidPinDurationSeconds(MAX_PIN_DURATION_SECONDS)).toBe(true)
    expect(isValidPinDurationSeconds(MAX_PIN_DURATION_SECONDS + 1)).toBe(false)
    expect(isValidPinDurationSeconds(0)).toBe(false)
    expect(isValidPinDurationSeconds(1.5)).toBe(false)
    expect(isValidPinDurationSeconds('7d')).toBe(false)
    expect(
      parsePinMessagePayload(
        JSON.stringify({
          type: 'pin_message',
          targetMessageId: 'm1',
          pinnedAt: 100,
          pinDurationSeconds: null
        })
      )
    ).not.toBeNull()
    expect(
      parsePinMessagePayload(
        JSON.stringify({
          type: 'pin_message',
          targetMessageId: '',
          pinnedAt: 100,
          pinDurationSeconds: null
        })
      )
    ).toBeNull()
    expect(
      parsePinMessagePayload(
        JSON.stringify({
          type: 'pin_message',
          targetMessageId: 'm1',
          pinnedAt: -1,
          pinDurationSeconds: null
        })
      )
    ).toBeNull()
    expect(parseUnpinMessagePayload(JSON.stringify({ type: 'unpin_message' }))).toBeNull()
    expect(parsePinMessagePayload('{bad json')).toBeNull()
  })
})

describe('pinned message list rules', () => {
  it('calculates expiry and detects expired pins', () => {
    const expiresAt = pinExpiresAt(1000, PIN_DURATION_24_HOURS)
    expect(expiresAt).toBe(1000 + PIN_DURATION_24_HOURS * 1000)
    expect(pinExpiresAt(1000, null)).toBeNull()
    expect(isPinExpired(entry('m1', 1000, { expiresAt: 2000 }), 1999)).toBe(false)
    expect(isPinExpired(entry('m1', 1000, { expiresAt: 2000 }), 2000)).toBe(true)
  })

  it('replaces the oldest pin when the Signal-style limit is reached', () => {
    let pins = [entry('m1', 100), entry('m2', 200), entry('m3', 300)]
    pins = applyPinEntry(pins, entry('m4', 400), 500)
    expect(pins.map((pin) => pin.messageId)).toEqual(['m2', 'm3', 'm4'])
    expect(pins).toHaveLength(MAX_PINNED_MESSAGES)

    const unchanged = applyPinEntry(pins, entry('m2', 50), 500)
    expect(unchanged.map((pin) => pin.messageId)).toEqual(['m2', 'm3', 'm4'])

    const replaced = applyPinEntry(pins, entry('m2', 600), 700)
    expect(replaced.map((pin) => pin.messageId)).toEqual(['m3', 'm4', 'm2'])
  })

  it('removes expired pins before enforcing the cap and supports unpin', () => {
    const pins = [
      entry('m1', 100, { expiresAt: 200 }),
      entry('m2', 150, { expiresAt: null }),
      entry('m3', 180, { expiresAt: null })
    ]
    const next = applyPinEntry(pins, entry('m4', 250), 300)
    expect(next.map((pin) => pin.messageId)).toEqual(['m2', 'm3', 'm4'])
    expect(removePinEntry(next, 'm3').map((pin) => pin.messageId)).toEqual(['m2', 'm4'])
    expect(findActivePin(next, 'm1', 300)).toBeUndefined()
    expect(findActivePin(next, 'm4', 300)?.messageId).toBe('m4')
  })

  it('sanitizes persisted maps and clamps old data', () => {
    const normalized = normalizePinnedEntriesByConversation({
      c1: [entry('m1', 100), entry('m2', 200), entry('m3', 300), entry('m4', 400)],
      c2: [{ messageId: '', pinnedAt: 1, pinnedBy: 'u', expiresAt: null }],
      c3: 'invalid'
    })
    expect(Object.keys(normalized)).toEqual(['c1'])
    expect(normalized.c1?.map((pin) => pin.messageId)).toEqual(['m2', 'm3', 'm4'])
    expect(clampPinnedEntries([])).toEqual([])
  })
})
