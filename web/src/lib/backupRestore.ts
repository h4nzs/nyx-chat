// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import {
  BACKUP_KDF_PARAMS,
  BackupFormatError,
  buildBackupArchive,
  deriveBackupKey,
  parseBackupArchive,
  readBackupHeader,
  type BackupCryptoBackend,
  type BackupKdfParams
} from './backupFormat'
import {
  BACKUP_TABLE_ORDER,
  buildBackupFrames,
  readBackupChunk,
  type BackupValueCodec
} from './backupPayload'
import {
  readBackupAttachmentTables,
  validateBackupAttachmentTables,
  verifyBackupAttachmentTables,
  writeBackupAttachments,
  type BackupAttachmentSodium,
  type BackupAttachmentStorage
} from './backupAttachments'
import { createLogger } from './logger'

const logger = createLogger('lib/backupRestore')

export type BackupProgress = (done: number, total: number) => void

export interface BackupStoreContext {
  key: Uint8Array
  crypto: BackupCryptoBackend
}

export function normalizeBackupPhrase(phrase: string): string {
  return phrase.trim().toLowerCase()
}

export interface BackupStore {
  readTables(
    tables?: readonly string[],
    onProgress?: BackupProgress,
    context?: BackupStoreContext
  ): Promise<Record<string, unknown[]>>
  writeTables(
    recordsByTable: Record<string, unknown[]>,
    onProgress?: BackupProgress,
    context?: BackupStoreContext
  ): Promise<void>
}

export interface CreateBackupReport {
  bytes: Uint8Array
  salt: Uint8Array
  size: number
  frameCount: number
  records: number
  tables: Record<string, number>
}

export interface RestoreBackupReport {
  formatVersion: number
  frameCount: number
  size: number
  records: number
  tables: Record<string, number>
}

export interface CreateBackupOptions {
  store: BackupStore
  key: Uint8Array
  crypto: BackupCryptoBackend
  codec: BackupValueCodec
  salt?: Uint8Array
  scramble?: boolean
  chunkBytes?: number
  tables?: readonly string[]
  onProgress?: BackupProgress
  marker?: string
}

export async function createFramedBackup(opts: CreateBackupOptions): Promise<CreateBackupReport> {
  const tables = opts.tables ?? BACKUP_TABLE_ORDER
  const recordsByTable = await opts.store.readTables(tables, opts.onProgress, {
    key: opts.key,
    crypto: opts.crypto
  })

  const frames = buildBackupFrames({
    recordsByTable,
    codec: opts.codec,
    chunkBytes: opts.chunkBytes,
    key: opts.key,
    scramble: opts.scramble ?? true,
    ...(opts.marker ? { marker: opts.marker } : {})
  })

  const archive = buildBackupArchive({
    frames,
    key: opts.key,
    crypto: opts.crypto,
    salt: opts.salt
  })

  const tableCounts: Record<string, number> = {}
  let records = 0
  for (const [table, rows] of Object.entries(recordsByTable)) {
    if (!rows || rows.length === 0) continue
    tableCounts[table] = rows.length
    records += rows.length
  }

  return {
    bytes: archive.bytes,
    salt: archive.salt,
    size: archive.bytes.length,
    frameCount: frames.length,
    records,
    tables: tableCounts
  }
}

export interface RestoreBackupOptions {
  store: BackupStore
  bytes: Uint8Array
  key: Uint8Array
  crypto: BackupCryptoBackend
  codec: BackupValueCodec
  onProgress?: BackupProgress
}

export async function restoreFramedBackup(
  opts: RestoreBackupOptions
): Promise<RestoreBackupReport> {
  const { frameCount, formatVersion } = readBackupHeader(opts.bytes)
  const { frames } = parseBackupArchive(opts.bytes, opts.key, opts.crypto)

  const recordsByTable: Record<string, unknown[]> = {}
  const tableCounts: Record<string, number> = {}
  let records = 0

  for (let i = 0; i < frames.length; i++) {
    const chunk = readBackupChunk(frames[i]!, opts.codec)
    if (chunk.k) {
      throw new BackupFormatError(
        'This is a device history archive (not a .nyxbak backup) — open it through the device linking flow'
      )
    }
    if (!recordsByTable[chunk.table]) recordsByTable[chunk.table] = []
    recordsByTable[chunk.table]!.push(...chunk.records)
    records += chunk.records.length
    tableCounts[chunk.table] = (tableCounts[chunk.table] ?? 0) + chunk.records.length
    opts.onProgress?.(i + 1, frames.length)
  }

  validateBackupAttachmentTables(recordsByTable)
  await opts.store.writeTables(recordsByTable, undefined, {
    key: opts.key,
    crypto: opts.crypto
  })

  return {
    formatVersion,
    frameCount,
    size: opts.bytes.length,
    records,
    tables: tableCounts
  }
}

export interface OpenBackupWithPhraseOptions {
  store: BackupStore
  bytes: Uint8Array
  phrase: string
  crypto: BackupCryptoBackend
  codec: BackupValueCodec
  params?: BackupKdfParams
  onProgress?: BackupProgress
}

export async function openFramedBackupWithPhrase(
  opts: OpenBackupWithPhraseOptions
): Promise<RestoreBackupReport> {
  const { salt } = readBackupHeader(opts.bytes)
  const key = await deriveBackupKey(
    normalizeBackupPhrase(opts.phrase),
    salt,
    opts.params ?? BACKUP_KDF_PARAMS
  )
  return restoreFramedBackup({
    store: opts.store,
    bytes: opts.bytes,
    key,
    crypto: opts.crypto,
    codec: opts.codec,
    onProgress: opts.onProgress
  })
}

export function assertRestorableBackupTables(recordsByTable: Record<string, unknown[]>): void {
  const hasMeta = (recordsByTable.sqliteMeta?.length ?? 0) > 0
  const hasRows =
    (recordsByTable.sqliteKv?.length ?? 0) > 0 || (recordsByTable.sqliteMessages?.length ?? 0) > 0
  if (!hasMeta && !hasRows) {
    throw new BackupFormatError(
      'This .nyxbak archive was made by an old client (no SQLite storage) and cannot be restored in this version'
    )
  }
}

function opfsAttachmentStorage(): BackupAttachmentStorage {
  return {
    list: async () => (await import('./opfsStorage')).listEncryptedFromOPFS(),
    write: async (id, data) => {
      const opfs = await import('./opfsStorage')
      await opfs.writeEncryptedToOPFS(id, data)
    },
    clear: async () => {
      const opfs = await import('./opfsStorage')
      await opfs.clearEncryptedOPFS()
    },
    replaceAll: async (entries) => {
      const opfs = await import('./opfsStorage')
      await opfs.replaceEncryptedOPFS(entries)
    }
  }
}

export async function liveBackupStore(): Promise<BackupStore> {
  const sqlite = await import('./storage/sqliteMessages')

  return {
    readTables: async (tables = BACKUP_TABLE_ORDER, onProgress, context) => {
      const wantsSqlite = tables.some(
        (table) => table === 'sqliteMeta' || table === 'sqliteKv' || table === 'sqliteMessages'
      )
      const wantsAttachments = tables.includes('mediaKeys') || tables.includes('attachments')
      const dump = wantsSqlite ? await sqlite.readSqliteBackup() : null
      let attachmentTables: { mediaKeys: unknown[]; attachments: unknown[] } | undefined
      if (wantsAttachments) {
        if (!context) {
          throw new BackupFormatError('Backup key and crypto are required to export attachments')
        }
        attachmentTables = await readBackupAttachmentTables({
          storage: opfsAttachmentStorage(),
          key: context.key,
          crypto: context.crypto
        })
      }

      const out: Record<string, unknown[]> = {}
      for (let i = 0; i < tables.length; i++) {
        const table = tables[i]!
        if (table === 'sqliteMeta') {
          out[table] = dump ? [{ key: 'dbKey', value: dump.key }] : []
        } else if (table === 'sqliteKv') {
          out[table] = dump ? dump.kv : []
        } else if (table === 'sqliteMessages') {
          out[table] = dump ? dump.messages : []
        } else if (table === 'mediaKeys') {
          out[table] = attachmentTables?.mediaKeys ?? []
        } else if (table === 'attachments') {
          out[table] = attachmentTables?.attachments ?? []
        } else {
          out[table] = []
        }
        onProgress?.(i + 1, tables.length)
      }
      return out
    },

    writeTables: async (recordsByTable, onProgress, context) => {
      assertRestorableBackupTables(recordsByTable)
      const hasAttachmentTables =
        Object.prototype.hasOwnProperty.call(recordsByTable, 'mediaKeys') ||
        Object.prototype.hasOwnProperty.call(recordsByTable, 'attachments')
      let validatedAttachments: Awaited<ReturnType<typeof verifyBackupAttachmentTables>> = null
      if (hasAttachmentTables) {
        if (!context) {
          throw new BackupFormatError('Backup key and crypto are required to restore attachments')
        }
        const sodium = await import('./sodiumInitializer').then((m) => m.getSodium())
        validatedAttachments = await verifyBackupAttachmentTables({
          recordsByTable,
          key: context.key,
          crypto: context.crypto,
          sodium: sodium as unknown as BackupAttachmentSodium
        })
      }

      const meta = (recordsByTable.sqliteMeta ?? []).find(
        (row): row is { key: string; value: Uint8Array } =>
          !!row && typeof row === 'object' && (row as { key?: unknown }).key === 'dbKey'
      )
      const hasSqliteRows =
        (recordsByTable.sqliteKv?.length ?? 0) > 0 ||
        (recordsByTable.sqliteMessages?.length ?? 0) > 0

      if (hasSqliteRows && !meta) {
        throw new BackupFormatError('Backup contains SQLite data without a database key')
      }
      let previousSqlite: Awaited<ReturnType<typeof sqlite.readSqliteBackup>> | null = null
      if (meta) {
        const key = meta.value
        if (!(key instanceof Uint8Array) || key.length !== 32) {
          throw new BackupFormatError('SQLite database key in the backup is invalid')
        }
        const kvRows = (recordsByTable.sqliteKv ?? []) as Array<{ key: string; value: unknown }>
        const messageRows = (recordsByTable.sqliteMessages ?? []) as Array<{
          id: string
          conversationId: string
        }>
        previousSqlite = await sqlite.readSqliteBackup().catch(() => null)
        await sqlite.restoreSqliteBackup(key, kvRows, messageRows)
      }

      try {
        // A backup without attachment tables must still clear stale OPFS attachments.
        await writeBackupAttachments(
          validatedAttachments ?? { entries: [] },
          opfsAttachmentStorage()
        )
      } catch (error) {
        if (previousSqlite) {
          await sqlite
            .restoreSqliteBackup(previousSqlite.key, previousSqlite.kv, previousSqlite.messages)
            .catch(() => {})
        }
        throw error
      }

      onProgress?.(Object.keys(recordsByTable).length, Object.keys(recordsByTable).length)
      if ((recordsByTable.sqliteMessages?.length ?? 0) > 0) {
        const { shadowVault } = await import('./shadowVaultDb')
        const repaired = await shadowVault.normalizeOrderIndex()
        if (repaired > 0) logger.info(`[Backup] order index repaired for ${repaired} messages`)
      }
    }
  }
}

export function averageFrameBytes(report: { size: number; frameCount: number }): number {
  if (report.frameCount <= 0) return 0
  return Math.round(report.size / report.frameCount)
}

const SIZE_UNITS = ['B', 'KB', 'MB', 'GB'] as const

export function formatBackupSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) throw new BackupFormatError('Invalid backup size')
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < SIZE_UNITS.length - 1) {
    value /= 1024
    unit++
  }
  const decimals = unit === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2
  return `${value.toFixed(decimals)} ${SIZE_UNITS[unit]}`
}
