// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach, vi } from 'vitest'

const sessionStore = new Map<string, string>()
const localStore = new Map<string, string>()

vi.stubGlobal('sessionStorage', {
  getItem: vi.fn((k: string) => sessionStore.get(k) ?? null),
  setItem: vi.fn((k: string, v: string) => {
    sessionStore.set(k, v)
  }),
  removeItem: vi.fn((k: string) => {
    sessionStore.delete(k)
  }),
  clear: vi.fn(() => sessionStore.clear())
})
vi.stubGlobal('localStorage', {
  getItem: vi.fn((k: string) => localStore.get(k) ?? null),
  setItem: vi.fn((k: string, v: string) => {
    localStore.set(k, v)
  }),
  removeItem: vi.fn((k: string) => {
    localStore.delete(k)
  }),
  clear: vi.fn(() => localStore.clear())
})

vi.mock('../keychainDb', () => ({
  migrateKeychainAtRestEncryption: vi.fn(async () => {})
}))
vi.mock('../sodiumInitializer', () => ({
  getSodium: vi.fn(async () => ({}))
}))

const fakeAuthState = { user: null as null | { id: string } }
;(globalThis as Record<string, unknown>).__nyxAuthStore = {
  getState: () => fakeAuthState
}

import {
  saveDeviceAutoUnlockKey,
  getDeviceAutoUnlockKey,
  setDeviceAutoUnlockReady,
  clearKeys,
  setAutoUnlockIdentity,
  __resetAutoUnlockIdentityForTest
} from '../keyStorage'

const KEY_A = 'nyx_device_auto_unlock_key:user-A'
const KEY_B = 'nyx_device_auto_unlock_key:user-B'
const READY_A = 'nyx_device_auto_unlock_ready:user-A'

function asUser(id: string) {
  fakeAuthState.user = { id }
}

beforeEach(() => {
  sessionStore.clear()
  localStore.clear()
  fakeAuthState.user = null
  __resetAutoUnlockIdentityForTest()
})

describe('auto-unlock key per user (kontrak [FIX #5])', () => {
  it('save for user A writes to the scoped slot, not the global one', async () => {
    asUser('user-A')
    await saveDeviceAutoUnlockKey('password-A')

    expect(sessionStore.has(KEY_A)).toBe(true)
    expect(sessionStore.has('nyx_device_auto_unlock_key')).toBe(false)
    expect(await getDeviceAutoUnlockKey()).toBe('password-A')
  })

  it('two alternating accounts → separate slots, no overwrite', async () => {
    asUser('user-A')
    await saveDeviceAutoUnlockKey('password-A')

    asUser('user-B')
    await saveDeviceAutoUnlockKey('password-B')

    expect(sessionStore.get(KEY_A)).toBeDefined()
    expect(sessionStore.get(KEY_B)).toBeDefined()

    asUser('user-A')
    expect(await getDeviceAutoUnlockKey()).toBe('password-A')
    asUser('user-B')
    expect(await getDeviceAutoUnlockKey()).toBe('password-B')
  })

  it("clearKeys (logout) for user A does NOT delete user B's slot", async () => {
    asUser('user-A')
    await saveDeviceAutoUnlockKey('password-A')
    await setDeviceAutoUnlockReady(true)

    asUser('user-B')
    await saveDeviceAutoUnlockKey('password-B')

    asUser('user-A')
    await clearKeys()

    expect(sessionStore.has(KEY_A)).toBe(false)
    expect(sessionStore.has(READY_A)).toBe(false)
    asUser('user-B')
    expect(await getDeviceAutoUnlockKey()).toBe('password-B')
  })

  it('global legacy key (unscoped) is still readable when the scoped slot is empty (migration)', async () => {
    asUser('user-A')
    sessionStore.set('nyx_device_auto_unlock_key', 'legacy-plain-key')

    expect(await getDeviceAutoUnlockKey()).toBe('legacy-plain-key')
  })

  it('register flow: setAutoUnlockIdentity is used when the user is not yet in store/localStorage', async () => {
    fakeAuthState.user = null
    localStore.delete('user')
    setAutoUnlockIdentity('user-new')

    await saveDeviceAutoUnlockKey('password-new')
    expect(sessionStore.has('nyx_device_auto_unlock_key:user-new')).toBe(true)

    expect(sessionStore.get('nyx_device_auto_unlock_key:user-new')).toBeDefined()
    expect(sessionStore.has('nyx_device_auto_unlock_key:anon')).toBe(false)

    asUser('user-new')
    expect(await getDeviceAutoUnlockKey()).toBe('password-new')

    asUser('user-A')
    expect(await getDeviceAutoUnlockKey()).toBeUndefined()
  })

  it('ready flag is also scoped per user', async () => {
    asUser('user-A')
    await setDeviceAutoUnlockReady(true)
    asUser('user-B')
    expect(sessionStore.has('nyx_device_auto_unlock_ready:user-B')).toBe(false)
  })
})
