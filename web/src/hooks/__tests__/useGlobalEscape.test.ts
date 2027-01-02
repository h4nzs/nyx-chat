// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useGlobalEscape } from '@hooks/useGlobalEscape'

describe('useGlobalEscape', () => {
  it('calls the callback and consumes Escape', () => {
    const callback = vi.fn()
    renderHook(() => useGlobalEscape(callback))
    const event = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })

    window.dispatchEvent(event)

    expect(callback).toHaveBeenCalledTimes(1)
    expect(event.defaultPrevented).toBe(true)
  })

  it('ignores Escape already handled by another layer', () => {
    const callback = vi.fn()
    renderHook(() => useGlobalEscape(callback))
    const event = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })
    event.preventDefault()

    window.dispatchEvent(event)

    expect(callback).not.toHaveBeenCalled()
  })

  it('ignores other keys', () => {
    const callback = vi.fn()
    renderHook(() => useGlobalEscape(callback))

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))

    expect(callback).not.toHaveBeenCalled()
  })

  it('does nothing while disabled', () => {
    const callback = vi.fn()
    renderHook(() => useGlobalEscape(callback, false))
    const event = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })

    window.dispatchEvent(event)

    expect(callback).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })

  it('calls the latest callback after a rerender without reattaching the listener', () => {
    const first = vi.fn()
    const second = vi.fn()
    const { rerender } = renderHook(({ callback }) => useGlobalEscape(callback), {
      initialProps: { callback: first }
    })

    rerender({ callback: second })
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }))

    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
  })
})
