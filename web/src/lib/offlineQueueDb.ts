// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { Message } from '@store/conversation'
import { deleteAppRow, getAppRow, listAppRows, putAppRow } from './storage/appStorage'
import { openLocalText, sealLocalText } from './localAtRest'
import { createLogger } from './logger'

const logger = createLogger('lib/offlineQueueDb')

export interface QueueItem {
  tempId: number
  conversationId: string
  data: Partial<Message>
  timestamp: number
  attempt: number
  nextRetryAt?: number
}

interface SealedQueueRow {
  id: number
  payload: string
}

type LegacyQueueRow = Partial<QueueItem>
type StoredQueueRow = SealedQueueRow | LegacyQueueRow

export const OFFLINE_QUEUE_MAX_ITEMS = 100
export const OFFLINE_QUEUE_MAX_AGE_MS = 24 * 60 * 60 * 1000

async function sealQueueItem(item: QueueItem): Promise<SealedQueueRow> {
  const payload = await sealLocalText(JSON.stringify(item))
  if (!payload) throw new Error('OFFLINE_QUEUE_SEAL_UNAVAILABLE')
  return { id: item.tempId, payload }
}

function normalizeQueueItem(value: unknown): QueueItem | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  if (typeof row.tempId !== 'number' || !Number.isFinite(row.tempId)) return null
  if (typeof row.conversationId !== 'string' || row.conversationId.length === 0) return null
  if (!row.data || typeof row.data !== 'object') return null
  const timestamp =
    typeof row.timestamp === 'number' && Number.isFinite(row.timestamp) ? row.timestamp : Date.now()
  const attempt =
    typeof row.attempt === 'number' && Number.isFinite(row.attempt)
      ? Math.min(1000, Math.max(0, Math.floor(row.attempt)))
      : 0
  const item: QueueItem = {
    tempId: row.tempId,
    conversationId: row.conversationId,
    data: row.data as Partial<Message>,
    timestamp,
    attempt
  }
  if (typeof row.nextRetryAt === 'number' && Number.isFinite(row.nextRetryAt)) {
    item.nextRetryAt = row.nextRetryAt
  }
  return item
}

function storedRowId(row: StoredQueueRow): number | undefined {
  if (typeof (row as SealedQueueRow).id === 'number') return (row as SealedQueueRow).id
  if (typeof (row as LegacyQueueRow).tempId === 'number') return (row as LegacyQueueRow).tempId
  return undefined
}

async function openQueueRow(row: StoredQueueRow): Promise<QueueItem | null> {
  if (typeof (row as SealedQueueRow).payload === 'string') {
    const plain = await openLocalText((row as SealedQueueRow).payload)
    if (!plain) return null
    try {
      return normalizeQueueItem(JSON.parse(plain))
    } catch {
      return null
    }
  }
  const legacy = normalizeQueueItem(row)
  if (!legacy) return null
  // Legacy plaintext rows are rewritten sealed in place; keep the item sendable if the vault is locked.
  try {
    await putAppRow('offlineQueue', legacy.tempId, await sealQueueItem(legacy))
  } catch (error) {
    logger.warn('[OfflineQueue] Failed to seal legacy row:', error)
  }
  return legacy
}

async function pruneOfflineQueue(now = Date.now()): Promise<void> {
  const rows = await listAppRows<StoredQueueRow>('offlineQueue')
  if (rows.length === 0) return
  const entries: Array<{ id: number | undefined; timestamp: number; expired: boolean }> = []
  for (const row of rows) {
    const item = await openQueueRow(row)
    entries.push({
      id: item?.tempId ?? storedRowId(row),
      timestamp: item?.timestamp ?? now,
      expired: item !== null && now - item.timestamp > OFFLINE_QUEUE_MAX_AGE_MS
    })
  }
  const toDelete = new Set<number>()
  for (const entry of entries) {
    if (entry.expired && entry.id !== undefined) toDelete.add(entry.id)
  }
  const remaining = entries.filter((entry) => !(entry.expired && entry.id !== undefined))
  if (remaining.length > OFFLINE_QUEUE_MAX_ITEMS) {
    remaining.sort((a, b) => a.timestamp - b.timestamp)
    for (const entry of remaining.slice(0, remaining.length - OFFLINE_QUEUE_MAX_ITEMS)) {
      if (entry.id !== undefined) toDelete.add(entry.id)
    }
  }
  for (const id of toDelete) await deleteAppRow('offlineQueue', id)
}

export async function addToQueue(
  conversationId: string,
  data: Partial<Message>,
  tempId: number
): Promise<void> {
  await putAppRow(
    'offlineQueue',
    tempId,
    await sealQueueItem({
      tempId,
      conversationId,
      data,
      timestamp: Date.now(),
      attempt: 0
    })
  )
  const rows = await listAppRows<StoredQueueRow>('offlineQueue')
  if (rows.length > OFFLINE_QUEUE_MAX_ITEMS) await pruneOfflineQueue()
}

export async function getQueueItems(): Promise<QueueItem[]> {
  const rows = await listAppRows<StoredQueueRow>('offlineQueue')
  const items: QueueItem[] = []
  for (const row of rows) {
    const item = await openQueueRow(row)
    if (item) items.push(item)
  }
  return items.sort((a, b) => a.timestamp - b.timestamp)
}

export async function removeFromQueue(tempId: number): Promise<void> {
  await deleteAppRow('offlineQueue', tempId)
}

export async function clearQueue(): Promise<void> {
  for (const row of await listAppRows<StoredQueueRow>('offlineQueue')) {
    const item = await openQueueRow(row)
    const id = item?.tempId ?? storedRowId(row)
    if (id !== undefined) await deleteAppRow('offlineQueue', id)
  }
}

export async function updateQueueAttempt(
  tempId: number,
  attempt: number,
  nextRetryAt?: number
): Promise<void> {
  const row = await getAppRow<StoredQueueRow>('offlineQueue', tempId)
  if (!row) return
  const item = await openQueueRow(row)
  if (!item) return
  item.attempt = attempt
  if (nextRetryAt !== undefined) item.nextRetryAt = nextRetryAt
  await putAppRow('offlineQueue', tempId, await sealQueueItem(item))
}
