// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { libsodiumBackupCrypto } from './backupFormat'
import { libsodiumBackupValueCodec, readBackupChunk, type BackupValueCodec } from './backupPayload'
import { parseBackupArchive, type BackupCryptoBackend } from './backupFormat'
import { getSodium } from './sodiumInitializer'
import { pushContactBundle, saveContactRecord } from './contactStore'
import { saveCachedGroupParticipants } from './keychainDb'
import { shadowVault } from './shadowVaultDb'
import type { ContactRecord, Conversation } from '@nyx/shared'
import type { Message } from '@store/conversation'

import {
  HISTORY_MARKER,
  HISTORY_TABLES,
  type CachedGroupParticipantsRecord
} from './linkHistoryExport'
import {
  consumeHistoryArchive,
  digestArchive,
  fetchHistoryArchive,
  getHistoryStatus,
  openArchiveKey,
  requestHistoryDownload
} from './linkHistoryClient'
import { HistorySignatureError, verifyHistoryManifest } from './historyArchiveSignature'
import { clearHistorySignerPin, readHistorySignerPin } from './historySignerPinStore'
import { createLogger } from './logger'

const logger = createLogger('lib/linkHistoryImport')

export interface HistoryImportReport {
  records: number
  tables: Record<string, number>
  messages: number
}

export interface HistoryImportProgress {
  frame: number
  totalFrames: number
  messages: number
}

export interface HistoryImportWriters {
  contacts?: (records: ContactRecord[]) => Promise<void>
  conversations?: (records: Conversation[]) => Promise<void>
  messages?: (records: Message[]) => Promise<void>
  groupCachedParticipants?: (records: CachedGroupParticipantsRecord[]) => Promise<void>
}

const MESSAGE_BATCH_SIZE = 250

function isHistoryTable(table: string): boolean {
  return (HISTORY_TABLES as readonly string[]).includes(table)
}

export async function importHistoryArchive(opts: {
  bytes: Uint8Array
  key: Uint8Array
  crypto?: BackupCryptoBackend
  codec?: BackupValueCodec
  writers?: HistoryImportWriters
  batchSize?: number
  onProgress?: (progress: HistoryImportProgress) => void
}): Promise<HistoryImportReport> {
  const sodium = await getSodium()
  const crypto =
    opts.crypto ??
    libsodiumBackupCrypto(sodium as unknown as Parameters<typeof libsodiumBackupCrypto>[0])
  const codec =
    opts.codec ??
    libsodiumBackupValueCodec(sodium as unknown as Parameters<typeof libsodiumBackupValueCodec>[0])

  const { frames } = parseBackupArchive(opts.bytes, opts.key, crypto)

  const contacts: ContactRecord[] = []
  const conversations: Conversation[] = []
  const cachedParticipants: CachedGroupParticipantsRecord[] = []
  const tables: Record<string, number> = {}
  const batchSize = Math.max(1, opts.batchSize ?? MESSAGE_BATCH_SIZE)

  const writeContacts =
    opts.writers?.contacts ??
    (async (rows) => {
      for (const row of rows) await saveContactRecord(row)
    })
  const writeConversations =
    opts.writers?.conversations ??
    (async (rows) => {
      for (const row of rows) await shadowVault.saveConversation(row)
    })
  const writeCachedParticipants =
    opts.writers?.groupCachedParticipants ??
    (async (rows) => {
      for (const row of rows) {
        await saveCachedGroupParticipants(row.conversationId, row.userIds)
      }
    })
  const writeMessages =
    opts.writers?.messages ??
    (async (rows) => {
      await shadowVault.upsertMessages(rows)
    })

  let pendingMessages: Message[] = []
  let writtenMessages = 0

  const flushMessages = async () => {
    if (pendingMessages.length === 0) return
    const batch = pendingMessages
    pendingMessages = []
    await writeMessages(batch)
    writtenMessages += batch.length
  }

  const chunks = frames.map((frame) => {
    const chunk = readBackupChunk(frame, codec)
    if (chunk.k !== HISTORY_MARKER) {
      throw new Error('HISTORY_MARKER_MISSING')
    }
    if (!isHistoryTable(chunk.table)) {
      throw new Error(`HISTORY_TABLE_UNKNOWN:${chunk.table}`)
    }
    return chunk
  })

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!

    if (chunk.table === 'contacts') {
      contacts.push(...(chunk.records as ContactRecord[]))
    } else if (chunk.table === 'conversations') {
      conversations.push(...(chunk.records as Conversation[]))
    } else if (chunk.table === 'groupCachedParticipants') {
      cachedParticipants.push(...(chunk.records as CachedGroupParticipantsRecord[]))
    } else if (chunk.table === 'messages') {
      pendingMessages.push(...(chunk.records as Message[]))
      while (pendingMessages.length >= batchSize) {
        await writeMessages(pendingMessages.slice(0, batchSize))
        pendingMessages = pendingMessages.slice(batchSize)
        writtenMessages += batchSize
      }
    }
    tables[chunk.table] = (tables[chunk.table] ?? 0) + chunk.records.length
    opts.onProgress?.({ frame: i + 1, totalFrames: frames.length, messages: writtenMessages })
  }

  if (contacts.length > 0) await writeContacts(contacts)
  if (conversations.length > 0) await writeConversations(conversations)
  if (cachedParticipants.length > 0) await writeCachedParticipants(cachedParticipants)
  await flushMessages()
  opts.onProgress?.({ frame: frames.length, totalFrames: frames.length, messages: writtenMessages })

  const records =
    contacts.length + conversations.length + cachedParticipants.length + writtenMessages
  return { records, tables, messages: writtenMessages }
}

export interface ReceiveHistoryResult {
  records: number
  messages: number
  size: number
}

export async function receiveLinkedHistory(opts?: {
  onProgress?: (progress: HistoryImportProgress) => void
  signerKeyPin?: string
}): Promise<ReceiveHistoryResult | null> {
  const status = await getHistoryStatus()
  if (status.state !== 'ready') {
    await clearHistorySignerPin()
    return null
  }

  const ticket = await requestHistoryDownload()
  const bytes = await fetchHistoryArchive(ticket.downloadUrl)

  if (bytes.length !== ticket.size) throw new Error('HISTORY_SIZE_MISMATCH')
  const digest = await digestArchive(bytes)
  if (digest !== ticket.digest) throw new Error('HISTORY_DIGEST_MISMATCH')

  const signerKeyPin = opts?.signerKeyPin ?? (await readHistorySignerPin())
  if (!signerKeyPin) {
    throw new HistorySignatureError('No pinned signer key for this history archive.')
  }
  const manifestOk = await verifyHistoryManifest(
    { deviceId: ticket.deviceId, size: ticket.size, records: ticket.records, digest },
    ticket.signature,
    ticket.signerSigningKeyV2,
    signerKeyPin
  )
  if (!manifestOk) throw new HistorySignatureError()

  const key = await openArchiveKey(ticket.sealedKey)
  const report = await importHistoryArchive({ bytes, key, onProgress: opts?.onProgress })
  if (report.records !== ticket.records)
    throw new HistorySignatureError('History record count mismatch.')

  await pushContactBundle().catch(() => {})

  try {
    const { useConversationStore } = await import('@store/conversation')
    await useConversationStore.getState().loadConversations()
  } catch (e) {
    logger.warn('[Link] Failed to reload the chat list after history import:', e)
  }

  try {
    await consumeHistoryArchive(digest)
  } catch (e) {
    logger.warn('[Link] Failed to delete the history archive after import:', e)
  }
  await clearHistorySignerPin()

  return { records: report.records, messages: report.messages, size: bytes.length }
}
