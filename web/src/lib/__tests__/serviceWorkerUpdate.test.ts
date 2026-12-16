// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  SW_RELOAD_MARKER,
  handleServiceWorkerUpdate,
  readReloadMarker,
  writeReloadMarker
} from '../serviceWorkerRegistration'

function effects(overrides: Partial<Parameters<typeof handleServiceWorkerUpdate>[0]> = {}) {
  return {
    isUpdate: false,
    alreadyReloaded: false,
    resync: vi.fn(),
    reload: vi.fn(),
    markReloaded: vi.fn(),
    ...overrides
  }
}

describe('handleServiceWorkerUpdate (R2)', () => {
  it('SW installed for the first time (not an update) → no reload, no resync', () => {
    const e = effects({ isUpdate: false })
    expect(handleServiceWorkerUpdate(e)).toBe(false)
    expect(e.reload).not.toHaveBeenCalled()
    expect(e.resync).not.toHaveBeenCalled()
  })

  it('first update in this tab → resync, mark, then reload', () => {
    const e = effects({ isUpdate: true })
    expect(handleServiceWorkerUpdate(e)).toBe(true)
    expect(e.resync).toHaveBeenCalledTimes(1)
    expect(e.markReloaded).toHaveBeenCalledTimes(1)
    expect(e.reload).toHaveBeenCalledTimes(1)
  })

  it('a later update in the same tab → still resyncs, BUT does not reload again (anti-loop)', () => {
    const e = effects({ isUpdate: true, alreadyReloaded: true })
    expect(handleServiceWorkerUpdate(e)).toBe(false)
    expect(e.resync).toHaveBeenCalledTimes(1)
    expect(e.reload).not.toHaveBeenCalled()
    expect(e.markReloaded).not.toHaveBeenCalled()
  })
})

describe('penanda reload di sessionStorage (R2)', () => {
  beforeEach(() => {
    sessionStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    sessionStorage.clear()
  })

  it('writing then reading the marker works', () => {
    expect(readReloadMarker()).toBe(false)
    writeReloadMarker()
    expect(sessionStorage.getItem(SW_RELOAD_MARKER)).toBe('1')
    expect(readReloadMarker()).toBe(true)
  })

  it('sessionStorage that throws → treated as "already happened" (no reload) and writing is safe', () => {
    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        throw new Error('closed for private mode')
      },
      setItem: () => {
        throw new Error('closed for private mode')
      }
    })

    expect(readReloadMarker()).toBe(true)
    expect(() => writeReloadMarker()).not.toThrow()
  })
})
