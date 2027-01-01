// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  readSqliteBackup: vi.fn(),
  restoreSqliteBackup: vi.fn(),
  listEncryptedFromOPFS: vi.fn(),
  writeEncryptedToOPFS: vi.fn(),
  clearEncryptedOPFS: vi.fn(),
  replaceEncryptedOPFS: vi.fn(),
  normalizeOrderIndex: vi.fn()
}))

vi.mock('../storage/sqliteMessages', () => ({
  readSqliteBackup: mocks.readSqliteBackup,
  restoreSqliteBackup: mocks.restoreSqliteBackup
}))
vi.mock('../opfsStorage', () => ({
  listEncryptedFromOPFS: mocks.listEncryptedFromOPFS,
  writeEncryptedToOPFS: mocks.writeEncryptedToOPFS,
  clearEncryptedOPFS: mocks.clearEncryptedOPFS,
  replaceEncryptedOPFS: mocks.replaceEncryptedOPFS
}))
vi.mock('../shadowVaultDb', () => ({
  shadowVault: { normalizeOrderIndex: mocks.normalizeOrderIndex }
}))

const { liveBackupStore } = await import('../backupRestore')
const { createMemoryAttachmentStorage, writeBackupAttachments } =
  await import('../backupAttachments')

const noAttachments = {
  sqliteMeta: [{ key: 'dbKey', value: new Uint8Array(32) }],
  sqliteKv: [],
  sqliteMessages: []
}

describe('backup restore: attachment cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.readSqliteBackup.mockRejectedValue(new Error('no previous database'))
    mocks.restoreSqliteBackup.mockResolvedValue(undefined)
    mocks.replaceEncryptedOPFS.mockResolvedValue(undefined)
    mocks.clearEncryptedOPFS.mockResolvedValue(undefined)
  })

  it('clears stale OPFS attachments when the backup has no attachment tables', async () => {
    const store = await liveBackupStore()
    await store.writeTables(noAttachments)

    expect(mocks.restoreSqliteBackup).toHaveBeenCalledTimes(1)
    expect(mocks.replaceEncryptedOPFS).toHaveBeenCalledWith([])
  })

  it('rolls back SQLite when clearing old attachments fails', async () => {
    const previous = { key: new Uint8Array(32).fill(7), kv: [], messages: [] }
    mocks.readSqliteBackup.mockResolvedValue(previous)
    mocks.replaceEncryptedOPFS.mockRejectedValue(new Error('opfs write failed'))

    const store = await liveBackupStore()
    await expect(store.writeTables(noAttachments)).rejects.toThrow('opfs write failed')
    expect(mocks.restoreSqliteBackup).toHaveBeenCalledTimes(2)
    expect(mocks.restoreSqliteBackup).toHaveBeenLastCalledWith(previous.key, [], [])
  })

  it('clears existing attachments when the restored attachment set is empty', async () => {
    const storage = createMemoryAttachmentStorage({ stale: new Uint8Array([1, 2, 3]) })
    await expect(writeBackupAttachments({ entries: [] }, storage)).resolves.toEqual({
      count: 0,
      sampleId: null
    })
    expect([...storage.data.keys()]).toEqual([])
  })
})
