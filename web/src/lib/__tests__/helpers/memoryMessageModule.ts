// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { DecryptedMessageRecord } from '../../storage/types'

type Row = DecryptedMessageRecord

function instantOf(row: Row): number {
  if (typeof row.orderBucketMs === 'number') return row.orderBucketMs
  const createdAt = row.createdAt
  if (typeof createdAt === 'string') {
    const parsed = Date.parse(createdAt)
    return Number.isFinite(parsed) ? parsed : 0
  }
  if (createdAt instanceof Date) return createdAt.getTime()
  return 0
}

interface SearchEntry {
  messageId: string
  conversationId: string
  fingerprint: string
  content: string
}

export function memoryMessageModule(rows: Map<string, Row>) {
  const all = (): Row[] => [...rows.values()]
  const byConversation = (conversationId: string): Row[] =>
    all().filter((row) => row.conversationId === conversationId)
  const searchEntries = new Map<string, SearchEntry>()

  return {
    readSqliteSearchEntries: async (conversationId: string) =>
      [...searchEntries.values()]
        .filter((entry) => entry.conversationId === conversationId)
        .map(({ messageId, fingerprint }) => ({ messageId, fingerprint })),
    putSqliteSearchEntry: async (entry: SearchEntry) => {
      searchEntries.set(entry.messageId, entry)
    },
    deleteSqliteSearchEntry: async (messageId: string) => {
      searchEntries.delete(messageId)
    },
    querySqliteSearchIds: async (conversationId: string, query: string, limit: number) => {
      const normalized = query.toLowerCase()
      if (!normalized || limit <= 0) return []
      return [...searchEntries.values()]
        .filter(
          (entry) => entry.conversationId === conversationId && entry.content.includes(normalized)
        )
        .slice(0, limit)
        .map((entry) => entry.messageId)
    },
    mirrorMessageRows: async (items: Row[]) => {
      for (const row of items) rows.set(String(row.id), row)
    },
    mirrorDeleteMessage: async (id: string) => {
      rows.delete(id)
      searchEntries.delete(id)
    },
    mirrorDeleteMessages: async (ids: string[]) => {
      for (const id of ids) {
        rows.delete(id)
        searchEntries.delete(id)
      }
    },
    mirrorDeleteConversation: async (conversationId: string) => {
      for (const [id, row] of rows) {
        if (row.conversationId === conversationId) {
          rows.delete(id)
          searchEntries.delete(id)
        }
      }
    },
    mirrorClearMessages: async () => {
      rows.clear()
      searchEntries.clear()
    },
    resetSqliteMessages: async () => {
      rows.clear()
      searchEntries.clear()
    },
    closeSqliteMessages: async () => {},
    readAllSqliteMessages: async (): Promise<Row[]> => all(),
    readSqliteConversationRows: async (conversationId: string): Promise<Row[]> =>
      byConversation(conversationId),
    readSqliteMessagesByIds: async (ids: string[]): Promise<Row[]> =>
      ids.map((id) => rows.get(id)).filter((row): row is Row => !!row),
    readSqliteMessage: async (id: string) => ({ available: true, row: rows.get(id) }),
    readSqliteMessages: async (
      conversationId: string,
      limit = 50,
      beforeDate?: string
    ): Promise<Row[]> => {
      const { resolveOrderInstants } = await import('../../localOrderKey')
      const { isExpiredMessageRow } = await import('../../localAtRest')
      const now = Date.now()
      const scoped: Row[] = []
      for (const row of byConversation(conversationId)) {
        if (await isExpiredMessageRow(row, now)) {
          rows.delete(String(row.id))
          continue
        }
        scoped.push(row)
      }
      const instants = await resolveOrderInstants(scoped)
      const before = beforeDate ? Date.parse(beforeDate) : Number.NaN
      const kept = scoped.filter((_row, index) =>
        Number.isFinite(before) ? (instants[index] ?? 0) <= before : true
      )
      const keptInstants = await resolveOrderInstants(kept)
      const ordered = kept
        .map((row, index) => ({ row, instant: keptInstants[index] ?? instantOf(row) }))
        .sort((a, b) => b.instant - a.instant)
        .slice(0, limit)
        .sort((a, b) => a.instant - b.instant)
      return ordered.map((entry) => entry.row)
    },
    cleanupExpiredSqliteMessages: async (): Promise<number> => {
      const { isExpiredMessageRow } = await import('../../localAtRest')
      const now = Date.now()
      let removed = 0
      for (const row of all()) {
        if (await isExpiredMessageRow(row, now)) {
          rows.delete(String(row.id))
          removed += 1
        }
      }
      return removed
    },
    readSqliteBackup: async () => ({
      key: new Uint8Array(32),
      kv: [],
      messages: all()
    }),
    restoreSqliteBackup: async (_key: Uint8Array, _kv: unknown[], messages: Row[]) => {
      rows.clear()
      searchEntries.clear()
      for (const row of messages) rows.set(String(row.id), row)
    }
  }
}
