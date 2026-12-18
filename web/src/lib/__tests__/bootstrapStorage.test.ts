// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../storage/appKv', () => ({
  getKvStore: async () => {
    throw new Error('bootstrap must not open SQLite')
  }
}))
vi.mock('../sodiumInitializer', () => ({
  getSodium: async () => ({ randombytes_buf: () => new Uint8Array(16) })
}))
vi.mock('../crypto-worker-proxy', () => ({
  workerPanicHash: async (password: string) => `panic-hash:${password}`
}))

const { getEncryptedKeys, saveEncryptedKeys, setPanicPassword, checkPanicPassword } =
  await import('../keyStorage')
const { getPersistentInstallationId } = await import('../../utils/fingerprint')
const { keyVault } = await import('../storage/idbKv')

describe('storage bootstrap before the vault opens', () => {
  beforeEach(async () => {
    await keyVault.clear()
    localStorage.clear()
  })

  it('encrypted keys round-trip through the vault IDB without SQLite', async () => {
    await saveEncryptedKeys('password-encrypted-bundle')
    await expect(getEncryptedKeys()).resolves.toBe('password-encrypted-bundle')
  })

  it('installation ID is stable and does not open SQLite', async () => {
    const first = await getPersistentInstallationId()
    const second = await getPersistentInstallationId()
    expect(second).toBe(first)
    expect(first.startsWith('nyx_inst_')).toBe(true)
  })

  it('panic hash is read before the vault opens (login after logout)', async () => {
    await setPanicPassword('panic-pass-123')
    await expect(checkPanicPassword('panic-pass-123')).resolves.toBe(true)
    await expect(checkPanicPassword('wrong-pass-123')).resolves.toBe(false)
  })

  it('a bare hash record is rejected', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await keyVault.put({ key: 'nyx_panic_hash', value: 'deadbeef' })
      await expect(checkPanicPassword('panic-pass-123')).resolves.toBe(false)
    } finally {
      err.mockRestore()
    }
  })
})
