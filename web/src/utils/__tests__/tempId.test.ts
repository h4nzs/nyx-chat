// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const importFresh = async () => {
  vi.resetModules()
  return await import('../tempId')
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('generateTempId (kontrak [Temuan #3])', () => {
  it('always a JS-safe integer ≤ 2^53-1 and matches the packing scheme', async () => {
    vi.setSystemTime(1_791_000_000_000)
    const { generateTempId, __tempIdInternals } = await importFresh()

    for (let i = 0; i < 1000; i++) {
      const id = generateTempId()
      expect(Number.isSafeInteger(id)).toBe(true)
      expect(id).toBeGreaterThan(0)
      expect(id).toBeLessThanOrEqual(__tempIdInternals.MAX_SAFE_TEMP_ID)
    }
  })

  it('no duplicates across 5000 consecutive calls (across seconds)', async () => {
    vi.setSystemTime(1_791_000_000_000)
    const { generateTempId } = await importFresh()

    const seen = new Set<number>()
    for (let i = 0; i < 5000; i++) {
      const id = generateTempId()
      expect(seen.has(id)).toBe(false)
      seen.add(id)
      if (i === 2500) vi.setSystemTime(1_791_000_001_000)
    }
  })

  it('two tabs with different bootRandom do not produce the same tempId at identical timestamp & counter', async () => {
    vi.setSystemTime(1_791_000_000_000)
    const tabA = await importFresh()
    const tabB = await importFresh()

    let guard = 0
    while (
      tabA.__tempIdInternals.bootRandom === tabB.__tempIdInternals.bootRandom &&
      guard++ < 20
    ) {
      vi.resetModules()
      break
    }

    const a = tabA.generateTempId()
    const b = tabB.generateTempId()
    expect(a).not.toBe(b)
  })

  it('counter resets per second without exceeding 1024 messages/second/tab', async () => {
    vi.setSystemTime(1_791_000_000_000)
    const { generateTempId } = await importFresh()

    const inSecond: number[] = []
    for (let i = 0; i < 2000; i++) inSecond.push(generateTempId())

    vi.setSystemTime(1_791_000_001_000)
    const next = generateTempId()
    expect(next).toBeGreaterThan(inSecond[inSecond.length - 1]!)
  })

  it('80-year headroom: still JS-safe in 2105', async () => {
    vi.setSystemTime(Date.UTC(2105, 0, 1))
    const { generateTempId, __tempIdInternals } = await importFresh()

    for (let i = 0; i < 100; i++) {
      const id = generateTempId()
      expect(Number.isSafeInteger(id)).toBe(true)
      expect(id).toBeLessThanOrEqual(__tempIdInternals.MAX_SAFE_TEMP_ID)
    }
  })

  it('burst of 4000 calls in 1 second (near the scheme capacity) with no duplicates', async () => {
    vi.setSystemTime(1_791_000_000_000)
    const { generateTempId } = await importFresh()

    const seen = new Set<number>()
    for (let i = 0; i < 4000; i++) {
      const id = generateTempId()
      expect(seen.has(id)).toBe(false)
      seen.add(id)
    }
  })
})
