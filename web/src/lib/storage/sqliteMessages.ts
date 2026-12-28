// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { DecryptedMessageRecord } from './types'
import { isExpiredMessageRows } from '../localAtRest'
import { orderBucketOf } from '../localOrderBucket'
import { pickOlderPage, resolveOrderInstants } from '../localOrderKey'
import type {
  MessageRow,
  MessageSearchEntry,
  MessageSearchStore,
  MessageStore,
  KvStore,
  KeyStore
} from './types'
import { getSqliteMessagesKey, persistSqliteMessagesKey } from './dbKey'
import { createKeyStore } from './keyStore'
import { initializeStorageSchema } from './schema'
import { SqliteWorkerClient } from './sqliteClient'
import {
  createSqliteKvStore,
  createSqliteMessageStore,
  createSqliteSearchStore
} from './sqliteStores'
import { broadcastMessagesChanged } from '../dbBroadcast'
import { STORAGE_PRUNE_BATCH, isStorageFullError, selectOldestMessages } from './storageFull'
import { createLogger } from '../logger'

const logger = createLogger('lib/storage/sqliteMessages')

const DB_NAME = '/nyx-messages.sqlite3'
const RESTORE_DB_NAME = '/nyx-messages.restore.sqlite3'
const PREVIOUS_DB_NAME = '/nyx-messages.previous.sqlite3'
const MAX_PRUNE_ATTEMPTS = 4
const READ_AHEAD = 32

let client: SqliteWorkerClient | null = null
let store: MessageStore | null = null
let search: MessageSearchStore | null = null
let kv: KvStore | null = null
let opening: Promise<MessageStore> | null = null

export async function openSqliteKeyStore(): Promise<KeyStore> {
  return createKeyStore(await openSqliteKvStore())
}

export async function openSqliteKvStore(): Promise<KvStore> {
  await openStore()
  if (!kv) throw new Error('SQLite kvStore table is unavailable')
  return kv
}

export interface SqliteBackupDump {
  key: Uint8Array
  kv: Array<{ key: string; value: unknown }>
  messages: MessageRow[]
}

export async function readSqliteBackup(): Promise<SqliteBackupDump> {
  const active = await openStore()
  if (!kv) throw new Error('SQLite kvStore table is unavailable')

  const key = await getSqliteMessagesKey()
  const kvRows: Array<{ key: string; value: unknown }> = []
  for (const name of await kv.keys()) {
    kvRows.push({ key: name, value: await kv.get(name) })
  }
  return { key, kv: kvRows, messages: await active.listAll() }
}

async function opfsRoot(): Promise<FileSystemDirectoryHandle> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
    throw new Error('OPFS is not available for SQLite restore')
  }
  return navigator.storage.getDirectory()
}

function opfsName(name: string): string {
  return name.replace(/^\//, '')
}

async function deleteSqliteOpfsDatabase(name = DB_NAME): Promise<void> {
  const root = await opfsRoot()
  const base = opfsName(name)
  for (const entry of [base, `${base}-journal`, `${base}-wal`, `${base}-shm`]) {
    try {
      await root.removeEntry(entry)
    } catch (error) {
      if ((error as { name?: string }).name !== 'NotFoundError') throw error
    }
  }
}

async function opfsFileExists(name: string): Promise<boolean> {
  const root = await opfsRoot()
  try {
    await root.getFileHandle(opfsName(name))
    return true
  } catch (error) {
    if ((error as { name?: string }).name === 'NotFoundError') return false
    throw error
  }
}

async function copySqliteOpfsDatabase(from: string, to: string): Promise<void> {
  const root = await opfsRoot()
  const source = await root.getFileHandle(opfsName(from))
  const target = await root.getFileHandle(opfsName(to), { create: true })
  const bytes = await (await source.getFile()).arrayBuffer()
  const writable = await target.createWritable()
  try {
    await writable.write(bytes)
  } finally {
    await writable.close()
  }
}

export async function restoreSqliteBackup(
  key: Uint8Array,
  kvRows: Array<{ key: string; value: unknown }>,
  messageRows: MessageRow[]
): Promise<void> {
  if (typeof Worker === 'undefined') {
    throw new Error('SQLite worker is unavailable; SQLite restore cannot run')
  }
  if (!(key instanceof Uint8Array) || key.length !== 32) {
    throw new Error('SQLite database key in the backup is invalid')
  }
  for (const item of kvRows) {
    if (!item || typeof item.key !== 'string') {
      throw new Error('sqliteKv row in the backup is invalid')
    }
  }
  for (const row of messageRows) {
    if (!row || typeof row.id !== 'string' || typeof row.conversationId !== 'string') {
      throw new Error('sqliteMessages row in the backup is invalid')
    }
  }

  await closeSqliteMessages()
  let active: SqliteWorkerClient | null = null
  let oldBackedUp = false
  let swapStarted = false
  let committed = false

  try {
    await deleteSqliteOpfsDatabase(RESTORE_DB_NAME)
    active = await SqliteWorkerClient.open({ key: key.slice(), dbName: RESTORE_DB_NAME })
    await initializeStorageSchema(active)
    const nextKv = createSqliteKvStore(active)
    const nextStore = createSqliteMessageStore(active)
    await nextKv.clear()
    for (const item of kvRows) await nextKv.put(item)
    await nextStore.clear()
    await nextStore.bulkPut(messageRows)

    const [{ n: writtenKv } = { n: 0 }] = await active.all<{ n: number }>(
      'SELECT COUNT(*) AS n FROM kvStore'
    )
    const [{ n: writtenMessages } = { n: 0 }] = await active.all<{ n: number }>(
      'SELECT COUNT(*) AS n FROM messages'
    )
    if (Number(writtenKv) !== kvRows.length || Number(writtenMessages) !== messageRows.length) {
      throw new Error('SQLite restore verification failed: row count does not match')
    }
    await active.close()
    active = null

    if (await opfsFileExists(DB_NAME)) {
      await deleteSqliteOpfsDatabase(PREVIOUS_DB_NAME)
      await copySqliteOpfsDatabase(DB_NAME, PREVIOUS_DB_NAME)
      oldBackedUp = true
    }
    swapStarted = true
    await deleteSqliteOpfsDatabase(DB_NAME)
    await copySqliteOpfsDatabase(RESTORE_DB_NAME, DB_NAME)
    await persistSqliteMessagesKey(key)
    committed = true

    await deleteSqliteOpfsDatabase(RESTORE_DB_NAME).catch((cleanupError) => {
      logger.warn('[storage] failed to delete the temporary database after restore', cleanupError)
    })
    await deleteSqliteOpfsDatabase(PREVIOUS_DB_NAME).catch((cleanupError) => {
      logger.warn('[storage] failed to delete the database backup after restore', cleanupError)
    })
  } catch (error) {
    try {
      await active?.close()
    } catch {}
    let rollbackFailed = false
    if (swapStarted && !committed) {
      try {
        await deleteSqliteOpfsDatabase(DB_NAME)
        if (oldBackedUp) await copySqliteOpfsDatabase(PREVIOUS_DB_NAME, DB_NAME)
      } catch (rollbackError) {
        rollbackFailed = true
        logger.error(
          '[storage] failed to restore the old database after a failed restore',
          rollbackError
        )
      }
    }
    await deleteSqliteOpfsDatabase(RESTORE_DB_NAME).catch(() => {})
    if (!rollbackFailed) {
      await deleteSqliteOpfsDatabase(PREVIOUS_DB_NAME).catch(() => {})
    }
    client = null
    store = null
    search = null
    kv = null
    opening = null
    throw error
  }

  client = null
  store = null
  search = null
  kv = null
  opening = null
}

function toMessageRow(row: DecryptedMessageRecord): MessageRow {
  const bucket =
    typeof row.orderBucketMs === 'number' && Number.isFinite(row.orderBucketMs)
      ? row.orderBucketMs
      : orderBucketOf(row.createdAt ?? null)
  return { ...row, orderBucketMs: bucket }
}

function asRecord(row: MessageRow): DecryptedMessageRecord {
  return row as unknown as DecryptedMessageRecord
}

async function openStore(): Promise<MessageStore> {
  if (store) return store
  if (opening) return opening

  opening = (async () => {
    try {
      const key = await getSqliteMessagesKey()
      client = await SqliteWorkerClient.open({ key, dbName: DB_NAME })
      await initializeStorageSchema(client)
      kv = createSqliteKvStore(client)
      store = createSqliteMessageStore(client)
      search = createSqliteSearchStore(client)
      return store
    } catch (error) {
      try {
        await client?.close()
      } catch {}
      client = null
      store = null
      search = null
      kv = null
      throw error
    } finally {
      opening = null
    }
  })()

  return opening
}

async function withStore(operation: (next: MessageStore) => Promise<void>): Promise<void> {
  await operation(await openStore())
}

async function openSearchStore(): Promise<MessageSearchStore> {
  await openStore()
  if (!search) throw new Error('SQLite search store is unavailable')
  return search
}

export async function readSqliteSearchEntries(
  conversationId: string
): Promise<Array<{ messageId: string; fingerprint: string }>> {
  return (await openSearchStore()).listFingerprints(conversationId)
}

export async function putSqliteSearchEntry(entry: MessageSearchEntry): Promise<void> {
  await (await openSearchStore()).put(entry)
}

export async function deleteSqliteSearchEntry(messageId: string): Promise<void> {
  await (await openSearchStore()).delete(messageId)
}

export async function querySqliteSearchIds(
  conversationId: string,
  query: string,
  limit: number
): Promise<string[]> {
  return (await openSearchStore()).query(conversationId, query, limit)
}

async function writeRowsWithPrune(next: MessageStore, rows: MessageRow[]): Promise<MessageRow[]> {
  const pruned: MessageRow[] = []
  let lastError: unknown

  for (let attempt = 0; attempt < MAX_PRUNE_ATTEMPTS; attempt += 1) {
    try {
      await next.bulkPut(rows)
      return pruned
    } catch (error) {
      if (!isStorageFullError(error)) throw error
      lastError = error

      const candidates = selectOldestMessages(await next.listAll(), STORAGE_PRUNE_BATCH)
      if (candidates.length === 0) throw error
      for (const row of candidates) await next.delete(row.id)
      pruned.push(...candidates)
    }
  }

  throw lastError
}

export async function mirrorMessageRows(rows: DecryptedMessageRecord[]): Promise<void> {
  if (rows.length === 0) return

  const next = await openStore()
  const pruned = await writeRowsWithPrune(next, rows.map(toMessageRow))

  const touched = new Set<string>()
  for (const row of rows) touched.add(row.conversationId)
  for (const row of pruned) touched.add(row.conversationId)
  for (const conversationId of touched) {
    broadcastMessagesChanged(conversationId)
  }

  if (pruned.length > 0) {
    logger.warn(`[storage] storage full: ${pruned.length} old messages deleted`)
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(
        new CustomEvent('nyx:storage-pruned', { detail: { count: pruned.length } })
      )
    }
  }
}

export async function mirrorDeleteMessage(id: string): Promise<void> {
  await withStore((next) => next.delete(id))
  broadcastMessagesChanged(null)
}

export async function mirrorDeleteMessages(ids: string[]): Promise<void> {
  if (ids.length === 0) return
  await withStore(async (next) => {
    for (const id of ids) await next.delete(id)
  })
  broadcastMessagesChanged(null)
}

export async function mirrorDeleteConversation(conversationId: string): Promise<void> {
  await withStore((next) => next.deleteByConversation(conversationId))
  broadcastMessagesChanged(conversationId)
}

export async function mirrorClearMessages(): Promise<void> {
  await withStore((next) => next.clear())
  broadcastMessagesChanged(null)
}

export async function readSqliteMessages(
  conversationId: string,
  limit: number,
  beforeDate?: string
): Promise<DecryptedMessageRecord[]> {
  const next = await openStore()
  {
    const parsedBefore = beforeDate ? Date.parse(beforeDate) : Number.NaN
    const beforeMs = Number.isFinite(parsedBefore) ? parsedBefore : null
    const beforeBucket = beforeMs !== null ? orderBucketOf(beforeMs) : null
    const rows =
      beforeMs === null
        ? await next.listByConversation(conversationId, { limit: limit + READ_AHEAD })
        : await next.listByConversation(conversationId, {
            beforeOrderBucketMs: beforeBucket ?? undefined
          })

    const now = Date.now()
    const expired = await isExpiredMessageRows(rows, now)
    const alive: MessageRow[] = []
    for (const [index, row] of rows.entries()) {
      if (expired[index]) {
        await next.delete(row.id).catch(() => {})
        continue
      }
      alive.push(row)
    }

    const records = alive.map(asRecord)
    const instants = await resolveOrderInstants(records)
    return pickOlderPage(records, instants, limit, beforeMs).page
  }
}

export async function readSqliteMessage(
  id: string
): Promise<{ available: boolean; row?: DecryptedMessageRecord }> {
  const row = await (await openStore()).get(id)
  return row ? { available: true, row: asRecord(row) } : { available: true }
}

export async function readAllSqliteMessages(): Promise<DecryptedMessageRecord[]> {
  return (await (await openStore()).listAll()).map(asRecord)
}

async function aliveRecords(rows: MessageRow[]): Promise<DecryptedMessageRecord[]> {
  const expired = await isExpiredMessageRows(rows, Date.now())
  return rows.filter((_row, index) => !expired[index]).map(asRecord)
}

// One full-table sweep per app start; the read path filters and drops expired rows it touches.
export async function cleanupExpiredSqliteMessages(): Promise<number> {
  const next = await openStore()
  const rows = await next.listAll()
  if (rows.length === 0) return 0
  const expired = await isExpiredMessageRows(rows, Date.now())
  const expiredIds = rows.filter((_row, index) => expired[index]).map((row) => row.id)
  for (const id of expiredIds) await next.delete(id).catch(() => {})
  if (expiredIds.length > 0) broadcastMessagesChanged(null)
  return expiredIds.length
}

export async function readSqliteConversationRows(
  conversationId: string
): Promise<DecryptedMessageRecord[]> {
  return aliveRecords(await (await openStore()).listByConversation(conversationId))
}

export async function readSqliteMessagesByIds(ids: string[]): Promise<DecryptedMessageRecord[]> {
  return aliveRecords(await (await openStore()).getMany(ids))
}

export async function resetSqliteMessages(): Promise<void> {
  await (await openStore()).clear()
}

export async function closeSqliteMessages(): Promise<void> {
  const pending = opening
  if (pending) {
    try {
      await pending
    } catch {}
  }

  const active = client
  client = null
  store = null
  search = null
  kv = null
  opening = null
  if (!active) return
  try {
    await active.close()
  } catch {}
}
