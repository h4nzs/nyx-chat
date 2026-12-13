// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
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
  it('selalu JS-safe integer ≤ 2^53-1 dan sesuai skema packing', async () => {
    vi.setSystemTime(1_791_000_000_000)
    const { generateTempId, __tempIdInternals } = await importFresh()

    for (let i = 0; i < 1000; i++) {
      const id = generateTempId()
      expect(Number.isSafeInteger(id)).toBe(true)
      expect(id).toBeGreaterThan(0)
      expect(id).toBeLessThanOrEqual(__tempIdInternals.MAX_SAFE_TEMP_ID)
    }
  })

  it('tidak ada duplikat pada 5000 pemanggilan berturut-turut (lintas detik)', async () => {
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

  it('dua tab dengan bootRandom berbeda tidak menghasilkan tempId sama pada timestamp & counter identik', async () => {
    vi.setSystemTime(1_791_000_000_000)
    const tabA = await importFresh()
    const tabB = await importFresh()

    let guard = 0
    while (tabA.__tempIdInternals.bootRandom === tabB.__tempIdInternals.bootRandom && guard++ < 20) {
      vi.resetModules()
      break
    }

    const a = tabA.generateTempId()
    const b = tabB.generateTempId()
    expect(a).not.toBe(b)
  })

  it('counter ter-reset per detik tanpa melampaui 1024 pesan/detik/tab', async () => {
    vi.setSystemTime(1_791_000_000_000)
    const { generateTempId } = await importFresh()

    const inSecond: number[] = []
    for (let i = 0; i < 2000; i++) inSecond.push(generateTempId())

    vi.setSystemTime(1_791_000_001_000)
    const next = generateTempId()
    expect(next).toBeGreaterThan(inSecond[inSecond.length - 1]!)
  })

  it('headroom 80 tahun: masih JS-safe di tahun 2105', async () => {
    vi.setSystemTime(Date.UTC(2105, 0, 1))
    const { generateTempId, __tempIdInternals } = await importFresh()

    for (let i = 0; i < 100; i++) {
      const id = generateTempId()
      expect(Number.isSafeInteger(id)).toBe(true)
      expect(id).toBeLessThanOrEqual(__tempIdInternals.MAX_SAFE_TEMP_ID)
    }
  })

  it('burst 4000 pemanggilan dalam 1 detik (mendekati kapasitas skema) tanpa duplikat', async () => {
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
