// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useNowThatUpdatesEveryMinute } from '@hooks/useNowThatUpdatesEveryMinute'

describe('useNowThatUpdatesEveryMinute', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('shares one minute timer between subscribers', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T10:00:00Z'))

    const first = renderHook(() => useNowThatUpdatesEveryMinute())
    const second = renderHook(() => useNowThatUpdatesEveryMinute())
    expect(first.result.current).toBe(second.result.current)

    act(() => {
      vi.advanceTimersByTime(60_000)
    })

    expect(first.result.current).toBe(new Date('2026-01-01T10:01:00Z').getTime())
    expect(second.result.current).toBe(first.result.current)
    first.unmount()
    second.unmount()
  })
})
