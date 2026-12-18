// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { KvStore, KeyStore } from '../storage/types'
import { createKeyStore } from '../storage/keyStore'

let keyStore: KeyStore | null = null

vi.mock('@lib/storage/sqliteMessages', () => ({
  openSqliteKeyStore: async () => keyStore
}))

vi.mock('@store/auth', () => ({
  useAuthStore: {
    getState: () => ({ getMasterSeedIfUnlocked: () => new Uint8Array(32).fill(3) })
  }
}))

vi.mock('@lib/crypto-worker-proxy', () => ({
  worker_encrypt_session_key: async (bytes: Uint8Array) => bytes.slice().reverse(),
  worker_decrypt_session_key: async (bytes: Uint8Array) => bytes.slice().reverse()
}))

vi.mock('@lib/sodiumInitializer', () => ({
  getSodium: async () => ({
    to_base64: (bytes: Uint8Array) =>
      Buffer.from(bytes)
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, ''),
    from_base64: (value: string) =>
      new Uint8Array(Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64')),
    base64_variants: { URLSAFE_NO_PADDING: 1 }
  })
}))

const {
  addSessionKey,
  getSessionKey,
  getLatestSessionKey,
  deleteSessionKeys,
  storeGroupKey,
  getGroupKey,
  deleteGroupKey,
  storeRatchetSession,
  getRatchetSession,
  getArchivedRatchetSessions,
  deleteRatchetSession,
  getGroupSkippedKey,
  deleteGroupSkippedKey,
  encryptValueAtRest
} = await import('../keychainDb')

function memoryKv(): KvStore {
  const rows = new Map<string, unknown>()
  return {
    get: async <T>(key: string) => rows.get(key) as T | undefined,
    put: async (item) => {
      rows.set(item.key, item.value)
    },
    delete: async (key) => {
      rows.delete(key)
    },
    deleteByPrefix: async (prefix) => {
      for (const key of rows.keys()) if (key.startsWith(prefix)) rows.delete(key)
    },
    clear: async () => {
      rows.clear()
    },
    keys: async () => [...rows.keys()]
  }
}

const bytes = (...values: number[]) => new Uint8Array(values)
const text = (value: Uint8Array) => new TextDecoder().decode(value)
const utf8 = (value: string) => Uint8Array.from(new TextEncoder().encode(value))

describe('keychain di KeyStore SQLite', () => {
  beforeEach(() => {
    keyStore = createKeyStore(memoryKv())
  })

  afterEach(() => {
    keyStore = null
  })

  it('session key: get, latest = largest name, and delete per conversation', async () => {
    await addSessionKey('c1', 's2', bytes(2))
    await addSessionKey('c1', 's1', bytes(1))
    await addSessionKey('c1', 's10', bytes(10))
    await addSessionKey('c2', 's1', bytes(9))

    expect(await getSessionKey('c1', 's1')).toEqual(bytes(1))
    expect(await getSessionKey('c1', 'missing')).toBeNull()

    const latest = await getLatestSessionKey('c1')
    expect(latest?.sessionId).toBe('s2')
    expect(latest?.key).toEqual(bytes(2))

    await storeGroupKey('c1', bytes(7))
    await deleteSessionKeys('c1')
    expect(await getSessionKey('c1', 's1')).toBeNull()
    expect(await getGroupKey('c1')).toEqual(bytes(7))
    expect(await getSessionKey('c2', 's1')).toEqual(bytes(9))
  })

  it('group key: store, read, delete', async () => {
    await storeGroupKey('g1', bytes(1, 2, 3))
    expect(await getGroupKey('g1')).toEqual(bytes(1, 2, 3))
    await deleteGroupKey('g1')
    expect(await getGroupKey('g1')).toBeNull()
  })

  it('ratchet: active state + 3-slot FIFO archive, and delete clears everything', async () => {
    await storeRatchetSession('r1', bytes(1))
    await storeRatchetSession('r1', bytes(2))
    await storeRatchetSession('r1', bytes(3))
    await storeRatchetSession('r1', bytes(4))

    expect(await getRatchetSession('r1')).toEqual(bytes(4))
    const archived = await getArchivedRatchetSessions('r1')
    expect(archived.map(text)).toEqual([text(bytes(3)), text(bytes(2)), text(bytes(1))])

    await storeRatchetSession('r1', bytes(5))
    expect((await getArchivedRatchetSessions('r1')).map(text)).toEqual([
      text(bytes(4)),
      text(bytes(3)),
      text(bytes(2))
    ])

    await deleteRatchetSession('r1')
    expect(await getRatchetSession('r1')).toBeNull()
    expect(await getArchivedRatchetSessions('r1')).toEqual([])
  })

  it('group skipped key: exact, fallback without keyId, suffix scan, and delete', async () => {
    await keyStore!.put('gskip:c1_sender_dev1_7', utf8(await encryptValueAtRest('mk-exact')))

    expect(await getGroupSkippedKey('c1', 'sender', 'dev1', 7)).toBe('mk-exact')
    expect(await getGroupSkippedKey('c1', 'sender', 'dev1', 7, 'k9')).toBe('mk-exact')
    expect(await getGroupSkippedKey('c1', 'sender', undefined, 7)).toBe('mk-exact')
    expect(await getGroupSkippedKey('c1', 'sender', 'dev2', 7)).toBeNull()

    await deleteGroupSkippedKey('c1', 'sender', 'dev1', 7)
    expect(await getGroupSkippedKey('c1', 'sender', 'dev1', 7)).toBeNull()
  })
})
