// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { openSqliteKvStore } from './sqliteMessages'
import type { KvStore } from './types'

export type AppTable =
  | 'conversations'
  | 'profileCache'
  | 'storyKeys'
  | 'stories'
  | 'storyReads'
  | 'storyLists'
  | 'storyPrefs'
  | 'offlineQueue'
  | 'vaultRetryBatches'
  | 'inboundEnvelopes'

const PREFIX: Record<AppTable, string> = {
  conversations: 'conversation:',
  profileCache: 'profile:',
  storyKeys: 'story:',
  stories: 'storyItem:',
  storyReads: 'storyRead:',
  storyLists: 'storyList:',
  storyPrefs: 'storyPref:',
  offlineQueue: 'offline:',
  vaultRetryBatches: 'vaultRetry:',
  inboundEnvelopes: 'inbound:'
}

async function openKv(): Promise<KvStore> {
  return openSqliteKvStore()
}

export async function getAppRow<T>(table: AppTable, id: string | number): Promise<T | undefined> {
  const kv = await openKv()
  return kv.get<T>(`${PREFIX[table]}${id}`)
}

export async function putAppRow<T>(table: AppTable, id: string | number, row: T): Promise<void> {
  const kv = await openKv()
  await kv.put({ key: `${PREFIX[table]}${id}`, value: row })
}

export async function deleteAppRow(table: AppTable, id: string | number): Promise<void> {
  const kv = await openKv()
  await kv.delete(`${PREFIX[table]}${id}`)
}

export async function listAppRows<T>(table: AppTable): Promise<T[]> {
  const kv = await openKv()
  const prefix = PREFIX[table]
  const rows: T[] = []
  for (const key of await kv.keys()) {
    if (!key.startsWith(prefix)) continue
    const row = await kv.get<T>(key)
    if (row !== undefined) rows.push(row)
  }
  return rows
}

export async function putAppRows<T>(table: AppTable, rows: T[]): Promise<void> {
  if (rows.length === 0) return
  const kv = await openKv()
  for (const row of rows) {
    const id =
      (row as { id?: string; storyId?: string; tempId?: number }).id ??
      (row as { storyId?: string }).storyId ??
      (row as { tempId?: number }).tempId
    if (id === undefined) throw new TypeError(`Row ${table} without an id`)
    await kv.put({ key: `${PREFIX[table]}${id}`, value: row })
  }
}

export async function clearAppTable(table: AppTable): Promise<void> {
  const kv = await openKv()
  await kv.deleteByPrefix(PREFIX[table])
}

export async function readAppTableRows(table: AppTable): Promise<unknown[]> {
  return listAppRows<unknown>(table)
}

export async function replaceAppTableRows(table: AppTable, rows: unknown[]): Promise<void> {
  await clearAppTable(table)
  await putAppRows(table, rows)
}

export type { KvStore }
