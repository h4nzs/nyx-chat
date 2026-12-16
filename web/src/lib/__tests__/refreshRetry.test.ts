// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi } from 'vitest'
import { classifyRefreshFailure, refreshWithRetry } from '../refreshRetry'

describe('refreshWithRetry', () => {
  it('success on the first attempt → only 1 call', async () => {
    const fn = vi.fn().mockResolvedValue({ accessToken: 'tok-1' })
    const res = await refreshWithRetry(fn, 3, 1)
    expect(res?.accessToken).toBe('tok-1')
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('transient failure 2× then success → retries until it succeeds (regression: do not log out)', async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new Error('network hiccup'))
      .mockRejectedValueOnce(new Error('concurrent rotation'))
      .mockResolvedValueOnce({ accessToken: 'tok-ok' })

    const res = await refreshWithRetry(fn, 3, 1)
    expect(res?.accessToken).toBe('tok-ok')
    expect(fn).toHaveBeenCalledTimes(3)
  })

  it('keeps failing → null after attempts tries', async () => {
    const fn = vi.fn().mockRejectedValue(new Error('401'))
    const res = await refreshWithRetry(fn, 3, 1)
    expect(res).toBeNull()
    expect(fn).toHaveBeenCalledTimes(3)
  })

  it('response without accessToken is treated as failure and retried', async () => {
    const fn = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ accessToken: 'tok-2' })
    const res = await refreshWithRetry(fn, 3, 1)
    expect(res?.accessToken).toBe('tok-2')
    expect(fn).toHaveBeenCalledTimes(2)
  })
})

describe('classifyRefreshFailure (BUGFIX 2026-10-18)', () => {
  it('401/403 = auth (the server really rejected the session)', () => {
    expect(classifyRefreshFailure({ status: 401 })).toBe('auth')
    expect(classifyRefreshFailure({ status: 403 })).toBe('auth')
  })

  it('network/timeout/5xx/unknown = transient (do not log out, do not revoke the family)', () => {
    expect(classifyRefreshFailure({ status: 0 })).toBe('transient')
    expect(classifyRefreshFailure({ status: 500 })).toBe('transient')
    expect(classifyRefreshFailure({ status: 429 })).toBe('transient')
    expect(classifyRefreshFailure(new Error('network down'))).toBe('transient')
    expect(classifyRefreshFailure(undefined)).toBe('transient')
  })

  it('401/403 = final: one attempt only, not retried', async () => {
    const kinds: string[] = []
    const fn = vi.fn().mockRejectedValue(Object.assign(new Error('unauthorized'), { status: 401 }))
    const res = await refreshWithRetry(fn, 3, 1, (kind) => kinds.push(kind))
    expect(res).toBeNull()
    expect(fn).toHaveBeenCalledTimes(1)
    expect(kinds).toEqual(['auth'])
  })

  it('transient failure still uses the full attempt budget', async () => {
    const kinds: string[] = []
    const fn = vi.fn().mockRejectedValue(Object.assign(new Error('timeout'), { status: 0 }))
    const res = await refreshWithRetry(fn, 3, 1, (kind) => kinds.push(kind))
    expect(res).toBeNull()
    expect(fn).toHaveBeenCalledTimes(3)
    expect(kinds).toEqual(['transient', 'transient', 'transient'])
  })

  it('a 2xx response without accessToken is reported as transient, then retry succeeds', async () => {
    const kinds: string[] = []
    const fn = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ accessToken: 'tok-3' })
    const res = await refreshWithRetry(fn, 3, 1, (kind) => kinds.push(kind))
    expect(res?.accessToken).toBe('tok-3')
    expect(kinds).toEqual(['transient'])
  })
})
