// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, beforeEach } from 'vitest'
import { runExclusive } from '../refreshLock'

describe('runExclusive (localStorage fallback)', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('serializes concurrently called tasks (never overlap)', async () => {
    let active = 0
    let maxActive = 0
    const task = async () => {
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise((r) => setTimeout(r, 40))
      active--
    }

    await Promise.all([runExclusive(task), runExclusive(task), runExclusive(task)])

    expect(maxActive).toBe(1)
  })

  it('releases the lock when done so the next task can enter', async () => {
    const order: string[] = []

    await runExclusive(async () => {
      order.push('first')
      await new Promise((r) => setTimeout(r, 20))
    })
    await runExclusive(async () => {
      order.push('second')
    })

    expect(order).toEqual(['first', 'second'])
    expect(localStorage.getItem('nyx_refresh_lock')).toBeNull()
  })

  it('takes over a stale lock (past the stale window) without waiting', async () => {
    const staleTs = Date.now() - 20_000
    localStorage.setItem('nyx_refresh_lock', `owner-old|${staleTs}`)

    let ran = false
    await runExclusive(async () => {
      ran = true
    })

    expect(ran).toBe(true)
    expect(localStorage.getItem('nyx_refresh_lock')).toBeNull()
  })

  it('only releases its own lock (does not delete another tab\'s)', async () => {
    let valueDuringFn: string | null = null
    await runExclusive(async () => {
      localStorage.setItem('nyx_refresh_lock', `tab-lain|${Date.now()}`)
      valueDuringFn = localStorage.getItem('nyx_refresh_lock')
    })

    expect(localStorage.getItem('nyx_refresh_lock')).toBe(valueDuringFn)
  })

  it('a failing fn still releases the lock (finally) and the error propagates', async () => {
    await expect(
      runExclusive(async () => {
        throw new Error('boom')
      })
    ).rejects.toThrow('boom')
    expect(localStorage.getItem('nyx_refresh_lock')).toBeNull()
  })
})