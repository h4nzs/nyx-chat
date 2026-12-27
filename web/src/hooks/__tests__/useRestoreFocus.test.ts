// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useRestoreFocus } from '@hooks/useRestoreFocus'

describe('useRestoreFocus', () => {
  it('returns focus to the element that was active before opening', () => {
    vi.useFakeTimers()
    const trigger = document.createElement('button')
    const other = document.createElement('button')
    document.body.append(trigger, other)
    trigger.focus()

    const { rerender, unmount } = renderHook(({ active }) => useRestoreFocus(active), {
      initialProps: { active: true }
    })

    other.focus()
    rerender({ active: false })
    act(() => {
      vi.runAllTimers()
    })

    expect(document.activeElement).toBe(trigger)
    unmount()
    trigger.remove()
    other.remove()
    vi.useRealTimers()
  })

  it('does nothing when never activated', () => {
    const { unmount } = renderHook(() => useRestoreFocus(false))
    expect(() => unmount()).not.toThrow()
  })
})
