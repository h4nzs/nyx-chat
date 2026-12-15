// Copyright (c) 2026 [han]. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

const kv = new Map<string, { key: string; value: unknown }>()
const localStore = new Map<string, string>()

;(globalThis as Record<string, unknown>).__ktVault = new Map<string, string>()

vi.stubGlobal('localStorage', {
  getItem: vi.fn((k: string) => localStore.get(k) ?? null),
  setItem: vi.fn((k: string, v: string) => { localStore.set(k, v) }),
  removeItem: vi.fn((k: string) => { localStore.delete(k) }),
  clear: vi.fn(() => localStore.clear()),
})
vi.stubGlobal('sessionStorage', {
  getItem: vi.fn(() => null),
  setItem: vi.fn(),
  removeItem: vi.fn(),
  clear: vi.fn(),
})

vi.mock('../storage/appKv', () => ({
  getKvStore: async () => ({
    get: async <T,>(key: string) => kv.get(key)?.value as T | undefined,
    put: async (item: { key: string; value: unknown }) => { kv.set(item.key, item) },
    delete: async (key: string) => { kv.delete(key) },
    deleteByPrefix: async (prefix: string) => {
      for (const key of kv.keys()) if (key.startsWith(prefix)) kv.delete(key)
    },
    clear: async () => { kv.clear() },
    keys: async () => [...kv.keys()],
  }),
}))
vi.mock('../keychainDb', () => ({
  migrateKeychainAtRestEncryption: vi.fn(async () => {}),
  encryptValueAtRest: vi.fn(async (value: string) => {
    const vault = (globalThis as Record<string, unknown>).__ktVault as Map<string, string>
    const token = `ENC1:tok-${vault.size + 1}`
    vault.set(token, value)
    return token
  }),
  decryptValueAtRest: vi.fn(async (value: string) => {
    const vault = (globalThis as Record<string, unknown>).__ktVault as Map<string, string>
    return vault.get(value) ?? null
  }),
}))
vi.mock('../sodiumInitializer', () => ({ getSodium: vi.fn(async () => ({})) }))

const fakeAuthState = { user: null as null | { id: string } }
;(globalThis as Record<string, unknown>).__nyxAuthStore = {
  getState: () => fakeAuthState,
}

import {
  saveKtIdentifier,
  getKtIdentifier,
  clearKtIdentifier,
  __resetAutoUnlockIdentityForTest,
} from '../keyStorage'

const ID_HASH_A = 'A'.repeat(43)
const ID_HASH_B = 'B'.repeat(43)
const SLOT_A = 'nyx_kt_identifier:user-A'

const asUser = (id: string) => { fakeAuthState.user = { id } }

beforeEach(() => {
  kv.clear()
  localStore.clear()
  ;(globalThis as Record<string, unknown>).__ktVault = new Map<string, string>()
  fakeAuthState.user = null
  __resetAutoUnlockIdentityForTest()
})

const storedValue = (slot: string): unknown => kv.get(slot)?.value

describe('identifier KT — penyimpanan ter-seal & scoped per user', () => {
  it('menyimpan ter-seal (bukan plaintext) di slot user aktif', async () => {
    asUser('user-A')
    await saveKtIdentifier(ID_HASH_A)

    const sealed = storedValue(SLOT_A)
    expect(typeof sealed).toBe('string')
    expect(String(sealed).startsWith('ENC1:')).toBe(true)
    expect(JSON.stringify([...kv.values()])).not.toContain(ID_HASH_A)
    expect(await getKtIdentifier()).toBe(ID_HASH_A)
  })

  it('akun B tidak mewarisi identifier akun A', async () => {
    asUser('user-A')
    await saveKtIdentifier(ID_HASH_A)

    asUser('user-B')
    expect(await getKtIdentifier()).toBeUndefined()

    await saveKtIdentifier(ID_HASH_B)
    expect(await getKtIdentifier()).toBe(ID_HASH_B)

    asUser('user-A')
    expect(await getKtIdentifier()).toBe(ID_HASH_A)
  })

  it('clearKtIdentifier (logout) hanya membuang slot user aktif', async () => {
    asUser('user-A')
    await saveKtIdentifier(ID_HASH_A)
    asUser('user-B')
    await saveKtIdentifier(ID_HASH_B)

    asUser('user-A')
    await clearKtIdentifier()

    expect(kv.has(SLOT_A)).toBe(false)
    asUser('user-B')
    expect(await getKtIdentifier()).toBe(ID_HASH_B)
  })

  it('register: userId eksplisit dipakai saat user belum ada di store', async () => {
    fakeAuthState.user = null
    await saveKtIdentifier(ID_HASH_A, 'user-new')
    expect(storedValue('nyx_kt_identifier:user-new')).toBeDefined()
    expect(storedValue('nyx_kt_identifier:anon')).toBeUndefined()
  })

  it('vault terkunci (dekripsi gagal) → undefined, bukan melempar', async () => {
    asUser('user-A')
    await saveKtIdentifier(ID_HASH_A)
    const keychain = await import('../keychainDb')
    vi.mocked(keychain.decryptValueAtRest).mockResolvedValueOnce(null)

    await expect(getKtIdentifier()).resolves.toBeUndefined()
  })
})

describe('wiring store auth — identifier disimpan & dilampirkan', () => {
  const authSource = () => readFileSync(path.join(here, '../../store/auth.ts'), 'utf8')

  it('login & register menyimpan identifier, logout membersihkannya', () => {
    const source = authSource()
    const saves = source.match(/await saveKtIdentifier\(/g) ?? []
    expect(saves.length, 'dua jalur: login + register').toBe(2)
    expect(source).toMatch(/await saveKtIdentifier\(usernameHash, res\.user\.id\)/)
    expect(source).toMatch(/await clearKtIdentifier\(\)/)
    const register = source.slice(
      source.indexOf('registerAndGeneratePhrase: async'),
      source.indexOf('return { phrase, userId: res.user.id };')
    )
    expect(register.indexOf('await saveKtIdentifier(usernameHash, res.user.id);'))
      .toBeGreaterThan(register.indexOf('retrievePrivateKeys(encryptedPrivateKeys, password)'))
    const lockApp = source.slice(source.indexOf('lockApp: async () => {'), source.indexOf('setDecryptedKeys: async'));
    expect(lockApp).not.toMatch(/clearKtIdentifier/)
  })

  it('upload bundle melampirkan identifier hanya bila tersedia', () => {
    const source = authSource()
    expect(source).toMatch(/const ktIdentifier = await getKtIdentifier\(\);/)
    expect(source).toMatch(/\.\.\.\(ktIdentifier \? \{ usernameHash: ktIdentifier \} : \{\}\)/)
    const bundleBody = source.slice(source.indexOf('const bundle = {'), source.indexOf('/api/keys/prekey-bundle'));
    for (const field of ['pqIdentityKey', 'signingKeyV2', 'signedPreKey']) {
      expect(bundleBody).toContain(field)
    }
  })
})
