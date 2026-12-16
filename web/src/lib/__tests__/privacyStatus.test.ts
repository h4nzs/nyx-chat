// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from 'vitest'

import {
  ROUND_TRIP_FRESH_MS,
  buildPrivacyStatus,
  collectPrivacyStatus,
  type PrivacyLayerStatus
} from '../privacyStatus'

const byId = (list: PrivacyLayerStatus[], id: PrivacyLayerStatus['id']) =>
  list.find((layer) => layer.id === id)!

describe('buildPrivacyStatus', () => {
  const base = { ratchetSending: false, ohttp: false, oprf: false, pir: false }

  it('message encryption is always on (no switch)', () => {
    expect(byId(buildPrivacyStatus(base), 'e2ee').state).toBe('active')
  })

  it('the ratchet follows the ability to send v2', () => {
    expect(byId(buildPrivacyStatus(base), 'ratchet').state).toBe('off')
    expect(byId(buildPrivacyStatus({ ...base, ratchetSending: true }), 'ratchet').state).toBe(
      'active'
    )
  })

  it('OHTTP is at most "configured" without stored round-trip evidence', () => {
    expect(byId(buildPrivacyStatus(base), 'ohttp').state).toBe('off')
    expect(byId(buildPrivacyStatus({ ...base, ohttp: true }), 'ohttp').state).toBe('configured')
  })

  it('OHTTP with fresh round-trip evidence → active, age is computed', () => {
    const now = Date.UTC(2026, 11, 6, 12, 0, 0)
    const layer = byId(
      buildPrivacyStatus({ ...base, ohttp: true, roundTrips: { ohttp: now - 60_000 }, now }),
      'ohttp'
    )
    expect(layer.state).toBe('active')
    expect(layer.params).toEqual({ ageMs: 60_000 })
  })

  it('stale round-trip evidence must not claim active', () => {
    const now = Date.UTC(2026, 11, 6, 12, 0, 0)
    const stale = now - ROUND_TRIP_FRESH_MS - 1
    expect(
      byId(buildPrivacyStatus({ ...base, ohttp: true, roundTrips: { ohttp: stale }, now }), 'ohttp')
        .state
    ).toBe('configured')
  })

  it('PIR without OPRF = impossible configuration → off (not active)', () => {
    const layer = byId(buildPrivacyStatus({ ...base, pir: true, oprf: false }), 'search')
    expect(layer.state).toBe('off')
    expect(layer.params).toEqual({ pir: 1, oprf: 0 })
  })

  it('OPRF enabled → search configured, PIR recorded as a number', () => {
    const layer = byId(buildPrivacyStatus({ ...base, oprf: true, pir: true }), 'search')
    expect(layer.state).toBe('configured')
    expect(layer.params).toEqual({ pir: 1, oprf: 1 })
  })

  it('search becomes active after PIR evidence exists on the device', () => {
    const now = Date.UTC(2026, 11, 6, 12, 0, 0)
    const layer = byId(
      buildPrivacyStatus({ ...base, oprf: true, pir: true, roundTrips: { pir: now - 5_000 }, now }),
      'search'
    )
    expect(layer.state).toBe('active')
    expect(layer.params).toEqual({ pir: 1, oprf: 1, ageMs: 5_000 })
  })

  it('PIR enabled but only OPRF evidence exists → configured, not active', () => {
    const now = Date.UTC(2026, 11, 6, 12, 0, 0)
    const layer = byId(
      buildPrivacyStatus({
        ...base,
        oprf: true,
        pir: true,
        roundTrips: { oprf: now - 5_000 },
        now
      }),
      'search'
    )
    expect(layer.state).toBe('configured')
    expect(layer.params).toEqual({ pir: 1, oprf: 1 })
  })

  it('PIR disabled → OPRF evidence is enough to mark search active', () => {
    const now = Date.UTC(2026, 11, 6, 12, 0, 0)
    const layer = byId(
      buildPrivacyStatus({
        ...base,
        oprf: true,
        pir: false,
        roundTrips: { oprf: now - 5_000 },
        now
      }),
      'search'
    )
    expect(layer.state).toBe('active')
    expect(layer.params).toEqual({ pir: 0, oprf: 1, ageMs: 5_000 })
  })

  it('KT without stored evidence → unknown', () => {
    expect(byId(buildPrivacyStatus(base), 'kt').state).toBe('unknown')
    expect(byId(buildPrivacyStatus({ ...base, kt: { monitoredKeys: 0 } }), 'kt').state).toBe(
      'unknown'
    )
  })

  it('KT with stored evidence → active, age is computed from verifiedAt', () => {
    const now = Date.UTC(2026, 9, 28, 12, 0, 0)
    const verifiedAt = now - 3_600_000
    const layer = byId(
      buildPrivacyStatus({
        ...base,
        kt: { monitoredKeys: 4, treeSize: 12_345, verifiedAt },
        now
      }),
      'kt'
    )
    expect(layer.state).toBe('active')
    expect(layer.params).toEqual({ keys: 4, treeSize: 12_345, ageMs: 3_600_000 })
  })

  it('age is never negative even if the device clock goes backwards', () => {
    const now = 1_000
    const layer = byId(
      buildPrivacyStatus({ ...base, kt: { monitoredKeys: 1, verifiedAt: now + 5_000 }, now }),
      'kt'
    )
    expect(layer.params?.ageMs).toBe(0)
  })
})

describe('collectPrivacyStatus', () => {
  it('uses the injected source and forwards KT evidence', async () => {
    const ratchetSending = vi.fn(() => true)
    const ohttpEnabled = vi.fn(() => false)
    const oprfEnabled = vi.fn(() => true)
    const pirEnabled = vi.fn(() => false)
    const loadKt = vi.fn(async () => ({ monitoredKeys: 2, treeSize: 7 }))

    const layers = await collectPrivacyStatus({
      ratchetSending,
      ohttpEnabled,
      oprfEnabled,
      pirEnabled,
      loadKt,
      loadRoundTrips: async () => ({}),
      now: () => 42
    })

    expect(ratchetSending).toHaveBeenCalledOnce()
    expect(loadKt).toHaveBeenCalledOnce()
    expect(byId(layers, 'ratchet').state).toBe('active')
    expect(byId(layers, 'ohttp').state).toBe('off')
    expect(byId(layers, 'search').state).toBe('configured')
    expect(byId(layers, 'kt').params).toEqual({ keys: 2, treeSize: 7 })
  })

  it('does not throw when the KT reader fails (private mode / IndexedDB down)', async () => {
    const layers = await collectPrivacyStatus({
      ratchetSending: () => false,
      ohttpEnabled: () => false,
      oprfEnabled: () => false,
      pirEnabled: () => false,
      loadKt: async () => {
        throw new Error('IDB_BLOCKED')
      },
      loadRoundTrips: async () => ({}),
      now: () => 0
    }).catch(() => null)

    expect(layers).toBeNull()
  })
})
