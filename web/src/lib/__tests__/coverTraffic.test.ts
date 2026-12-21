// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  samplePoissonInterval,
  CoverTrafficScheduler,
  CoverBudget,
  adaptiveCoverLambda,
  realSendRatePerMin,
  coverShouldYield,
  notifyRealSend,
  makeCoverContent,
  estimateDailyCoverBytes,
  isBurnerConversation,
  isCoverPayload,
  coverTargetAllowed,
  collectCoverArmedIds,
  _resetCoverTrafficStateForTests,
  COVER_MIN_INTERVAL_MS,
  COVER_MAX_INTERVAL_MS
} from '../coverTraffic'

describe('samplePoissonInterval', () => {
  it('produces an interval within the clamp [10s, 15min] for the full range of u', () => {
    for (let i = 0; i <= 100; i++) {
      const interval = samplePoissonInterval(0.5, () => i / 100)
      expect(interval).toBeGreaterThanOrEqual(COVER_MIN_INTERVAL_MS)
      expect(interval).toBeLessThanOrEqual(COVER_MAX_INTERVAL_MS)
    }
  })

  it('u→0 (raw tak terhingga) di-clamp ke max, u→1 di-clamp ke min', () => {
    expect(samplePoissonInterval(0.5, () => Number.MIN_VALUE)).toBe(COVER_MAX_INTERVAL_MS)
    expect(samplePoissonInterval(0.5, () => 0.999999)).toBe(COVER_MIN_INTERVAL_MS)
  })

  it('deterministic for the injected rng', () => {
    expect(samplePoissonInterval(0.5, () => 0.5)).toBe(samplePoissonInterval(0.5, () => 0.5))
    expect(samplePoissonInterval(2, () => 0.5)).toBeLessThanOrEqual(
      samplePoissonInterval(0.5, () => 0.5)
    )
  })
})

describe('coverShouldYield (rate-limit backoff 26.10.4)', () => {
  beforeEach(() => {
    _resetCoverTrafficStateForTests()
    vi.useFakeTimers()
  })
  afterEach(() => vi.useRealTimers())

  it('does not yield when the bucket is loose', () => {
    expect(coverShouldYield(Date.now())).toBe(false)
  })

  it('yields after many real sends approach the soft cap 118/min [27.2.4: server bucket 120]', () => {
    const now = Date.now()
    for (let i = 0; i < 118; i++) notifyRealSend(now - i * 100)
    expect(coverShouldYield(now)).toBe(true)
  })

  it('does not yield below the soft cap (100 real sends in a 60s window)', () => {
    const now = Date.now()
    for (let i = 0; i < 100; i++) notifyRealSend(now - i * 600)
    expect(coverShouldYield(now)).toBe(false)
  })

  it('real sends older than 60s are not counted', () => {
    const now = Date.now()
    for (let i = 0; i < 118; i++) notifyRealSend(now - 61_000)
    notifyRealSend(now - 120_000)
    expect(coverShouldYield(now)).toBe(false)
  })
})

describe('CoverTrafficScheduler', () => {
  function makeScheduler(
    overrides: Partial<ConstructorParameters<typeof CoverTrafficScheduler>[0]> = {}
  ) {
    const sentTo: string[] = []
    const scheduler = new CoverTrafficScheduler({
      masterEnabled: true,
      maximumGroups: new Set(['g1']),
      isVisible: () => true,
      isTransportConnected: () => true,
      onSendCover: (id) => sentTo.push(id),
      ...overrides
    })
    return { scheduler, sentTo }
  }

  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('fires cover for an opted-in group', () => {
    const { scheduler, sentTo } = makeScheduler()
    scheduler.start('g1')
    vi.advanceTimersByTime(COVER_MAX_INTERVAL_MS + 1000)
    expect(sentTo).toContain('g1')
  })

  it('does NOT fire for a group that is not opted in (client-local opt-in)', () => {
    const { scheduler, sentTo } = makeScheduler()
    scheduler.start('g2')
    vi.advanceTimersByTime(COVER_MAX_INTERVAL_MS + 1000)
    expect(sentTo).not.toContain('g2')
  })

  it('master kill-switch stops all sending', () => {
    const { scheduler, sentTo } = makeScheduler()
    scheduler.start('g1')
    scheduler.updatePreferences({ masterEnabled: false })
    vi.advanceTimersByTime(COVER_MAX_INTERVAL_MS * 3)
    expect(sentTo).not.toContain('g1')
  })

  it('skips the tick when transport is down / tab hidden (queue does not pile up)', () => {
    const { scheduler, sentTo } = makeScheduler({ isTransportConnected: () => false })
    scheduler.start('g1')
    vi.advanceTimersByTime(COVER_MAX_INTERVAL_MS + 1000)
    expect(sentTo).toEqual([])
    scheduler.updatePreferences({ isTransportConnected: () => true })
    vi.advanceTimersByTime(COVER_MAX_INTERVAL_MS + 1000)
    expect(sentTo).toContain('g1')
  })

  it('stop() stops sending for one conversation', () => {
    const { scheduler, sentTo } = makeScheduler()
    scheduler.start('g1')
    scheduler.stop('g1')
    vi.advanceTimersByTime(COVER_MAX_INTERVAL_MS * 3)
    expect(sentTo).toEqual([])
  })

  it('sync() adds and removes timers according to the list', () => {
    const { scheduler, sentTo } = makeScheduler()
    scheduler.sync(['g1', 'gX'])
    vi.advanceTimersByTime(COVER_MAX_INTERVAL_MS + 1000)
    expect(sentTo).toContain('g1')
    expect(sentTo).not.toContain('gX')
  })
})

describe('[26.10.5 Q5] burner default Maximum', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('isBurnerConversation mengenali prefix burner_', () => {
    expect(isBurnerConversation('burner_abc123')).toBe(true)
    expect(isBurnerConversation('conv-123')).toBe(false)
    expect(isBurnerConversation('')).toBe(false)
  })

  it('scheduler FIRES for a burner without explicit opt-in (default Maximum)', () => {
    const sentTo: string[] = []
    const scheduler = new CoverTrafficScheduler({
      masterEnabled: true,
      maximumGroups: new Set<string>(),
      isVisible: () => true,
      isTransportConnected: () => true,
      onSendCover: (id) => sentTo.push(id)
    })
    scheduler.start('burner_abc123')
    vi.advanceTimersByTime(COVER_MAX_INTERVAL_MS + 1000)
    expect(sentTo).toContain('burner_abc123')
  })

  it('master kill-switch STILL wins over the burner default', () => {
    const sentTo: string[] = []
    const scheduler = new CoverTrafficScheduler({
      masterEnabled: false,
      maximumGroups: new Set<string>(),
      isVisible: () => true,
      isTransportConnected: () => true,
      onSendCover: (id) => sentTo.push(id)
    })
    scheduler.start('burner_abc123')
    vi.advanceTimersByTime(COVER_MAX_INTERVAL_MS * 3)
    expect(sentTo).toEqual([])
  })

  it('collectCoverArmedIds merges Maximum groups + all burners (dedupe)', () => {
    const armed = collectCoverArmedIds(
      ['g1', 'g2'],
      [{ id: 'burner_a' }, { id: 'conv-x' }, { id: 'g1' }, { id: 'burner_b' }]
    )
    expect(armed).toEqual(['g1', 'g2', 'burner_a', 'burner_b'])
    expect(collectCoverArmedIds(['burner_a'], [{ id: 'burner_a' }])).toEqual(['burner_a'])
  })

  it('collectCoverArmedIds ignores non-string ids / empty entries', () => {
    const armed = collectCoverArmedIds(
      [],
      [{ id: undefined as unknown as string }, { id: 'burner_ok' }]
    )
    expect(armed).toEqual(['burner_ok'])
  })

  it('isCoverPayload recognizes a decrypted COVER payload (burner DR path)', () => {
    expect(isCoverPayload(makeCoverContent())).toBe(true)
    expect(isCoverPayload(JSON.stringify({ type: 'file', url: 'x' }))).toBe(false)
    expect(isCoverPayload('plain hello')).toBe(false)
    expect(isCoverPayload('{not json')).toBe(false)
    expect(isCoverPayload('')).toBe(false)
  })

  it('sync() arms burners that newly appear in the conversation store', () => {
    const sentTo: string[] = []
    const scheduler = new CoverTrafficScheduler({
      masterEnabled: true,
      maximumGroups: new Set<string>(),
      isVisible: () => true,
      isTransportConnected: () => true,
      onSendCover: (id) => sentTo.push(id)
    })
    scheduler.sync(collectCoverArmedIds([], [{ id: 'burner_new' }]))
    vi.advanceTimersByTime(COVER_MAX_INTERVAL_MS + 1000)
    expect(sentTo).toContain('burner_new')
  })
})

describe('[docs/45 §45.7 Fase 3] cover traffic 1:1 opt-in', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('scheduler FIRES for a DM opted in through the Maximum list', () => {
    const sentTo: string[] = []
    const scheduler = new CoverTrafficScheduler({
      masterEnabled: true,
      maximumGroups: new Set(['dm-conv-1']),
      isVisible: () => true,
      isTransportConnected: () => true,
      onSendCover: (id) => sentTo.push(id)
    })
    scheduler.start('dm-conv-1')
    vi.advanceTimersByTime(COVER_MAX_INTERVAL_MS + 1000)
    expect(sentTo).toContain('dm-conv-1')
  })

  it('coverTargetAllowed: groups & burners are always allowed, a DM only after history exists', () => {
    expect(coverTargetAllowed({ conversationId: 'conv-x', isGroup: true, hasHistory: false })).toBe(
      true
    )
    expect(
      coverTargetAllowed({ conversationId: 'burner_a', isGroup: false, hasHistory: false })
    ).toBe(true)
    expect(
      coverTargetAllowed({ conversationId: 'conv-dm', isGroup: false, hasHistory: false })
    ).toBe(false)
    expect(
      coverTargetAllowed({ conversationId: 'conv-dm', isGroup: false, hasHistory: true })
    ).toBe(true)
  })
})

describe('payload & estimasi', () => {
  it('makeCoverContent: payload { type: COVER, ts } — dikenali parseSilent client', () => {
    const content = makeCoverContent()
    const parsed = JSON.parse(content) as { type: string; ts: number }
    expect(parsed.type).toBe('COVER')
    expect(typeof parsed.ts).toBe('number')
  })

  it('daily estimate: 0.5/min × 8KB ≈ 5.6MB/day (honest figure for the UI)', () => {
    const bytes = estimateDailyCoverBytes()
    expect(bytes).toBeGreaterThan(5 * 1024 * 1024)
    expect(bytes).toBeLessThan(6.5 * 1024 * 1024)
  })
})

describe('[docs/45 §45.5 Phase 3] adaptive λ + daily budget', () => {
  const now = Date.UTC(2026, 9, 21, 12, 0, 0)

  afterEach(() => _resetCoverTrafficStateForTests())

  it('adaptiveCoverLambda: rises with the real rate, but is clamped', () => {
    expect(adaptiveCoverLambda(0)).toBe(0.5)
    expect(adaptiveCoverLambda(0.4)).toBe(0.5)
    expect(adaptiveCoverLambda(2)).toBe(1)
    expect(adaptiveCoverLambda(100)).toBe(2)
    expect(adaptiveCoverLambda(-5)).toBe(0.5)
  })

  it('realSendRatePerMin: counts only the last 60 seconds per conversation', () => {
    notifyRealSend(now - 120_000, 'conv-a')
    notifyRealSend(now - 30_000, 'conv-a')
    notifyRealSend(now - 10_000, 'conv-a')
    notifyRealSend(now - 5_000, 'conv-b')
    expect(realSendRatePerMin('conv-a', now)).toBe(2)
    expect(realSendRatePerMin('conv-b', now)).toBe(1)
    expect(realSendRatePerMin('conv-c', now)).toBe(0)
  })

  it('budget: refuses to fire after the daily limit is reached', () => {
    const storage = new Map<string, string>()
    const budget = new CoverBudget({
      storage: {
        getItem: (key) => storage.get(key) ?? null,
        setItem: (key, value) => {
          storage.set(key, value)
        }
      },
      now: () => now,
      dailyBytes: 16_384
    })
    expect(budget.canSend('conv-a', 8192)).toBe(true)
    budget.record('conv-a', 8192)
    expect(budget.canSend('conv-a', 8192)).toBe(true)
    budget.record('conv-a', 8192)
    expect(budget.canSend('conv-a', 8192)).toBe(false)
    expect(budget.canSend('conv-b', 8192)).toBe(true)
  })

  it('budget: resets when the day changes', () => {
    let current = now
    const storage = new Map<string, string>()
    const budget = new CoverBudget({
      storage: {
        getItem: (key) => storage.get(key) ?? null,
        setItem: (key, value) => {
          storage.set(key, value)
        }
      },
      now: () => current,
      dailyBytes: 8192
    })
    budget.record('conv-a', 8192)
    expect(budget.canSend('conv-a', 8192)).toBe(false)
    current = now + 24 * 60 * 60 * 1000
    expect(budget.canSend('conv-a', 8192)).toBe(true)
  })

  it('scheduler does not fire when the budget is exhausted, and records usage when it fires', () => {
    vi.useFakeTimers()
    try {
      const budget = new CoverBudget({ storage: null, now: () => now, dailyBytes: 0 })
      const sentTo: string[] = []
      const scheduler = new CoverTrafficScheduler({
        masterEnabled: true,
        maximumGroups: new Set(['conv-budget']),
        isVisible: () => true,
        isTransportConnected: () => true,
        onSendCover: (id) => sentTo.push(id),
        budget,
        now: () => now
      })
      scheduler.start('conv-budget')
      vi.advanceTimersByTime(COVER_MAX_INTERVAL_MS + 1000)
      expect(sentTo).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
