// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { createWithEqualityFn } from 'zustand/traditional'
import { decryptVaultText } from '@lib/shadowVaultDb'
import { openOrderInstant, resolveOrderInstants } from '@lib/localOrderKey'
import { openLocalFlag } from '@lib/localAtRest'
import { searchRowFingerprint } from '@lib/searchIndex'
import type { DecryptedMessageRecord } from '@lib/storage/types'
import {
  deleteSqliteSearchEntry,
  putSqliteSearchEntry,
  querySqliteSearchIds,
  readSqliteConversationRows,
  readSqliteMessagesByIds,
  readSqliteSearchEntries
} from '@lib/storage/sqliteMessages'
import type { Message } from './conversation'
import type { MessageId } from '@nyx/shared'
import { createLogger } from '../lib/logger'

const logger = createLogger('store/messageSearch')

export const SEARCH_CANDIDATE_LIMIT = 200

const plaintextCache = new Map<string, string>()

export function resetSearchIndexForTests(): void {
  plaintextCache.clear()
}

async function syncConversationIndex(conversationId: string): Promise<DecryptedMessageRecord[]> {
  const rows = await readSqliteConversationRows(conversationId)
  const existing = new Map(
    (await readSqliteSearchEntries(conversationId)).map((entry) => [
      entry.messageId,
      entry.fingerprint
    ])
  )
  const seen = new Set<string>()

  for (const row of rows) {
    const id = String(row.id)
    seen.add(id)
    const fingerprint = searchRowFingerprint(row)
    if (existing.get(id) === fingerprint) continue

    const isViewOnce = (await openLocalFlag(row.isViewOnce)) === true
    const isDeletedLocal = (await openLocalFlag(row.isDeletedLocal)) === true
    if (isViewOnce || isDeletedLocal || !row.content) {
      if (existing.has(id)) await deleteSqliteSearchEntry(id)
      plaintextCache.delete(id)
      continue
    }

    const plainText = await decryptVaultText(row.content)
    if (plainText) {
      await putSqliteSearchEntry({
        messageId: id,
        conversationId,
        fingerprint,
        content: plainText.toLowerCase()
      })
      plaintextCache.set(id, plainText)
    } else {
      if (existing.has(id)) await deleteSqliteSearchEntry(id)
      plaintextCache.delete(id)
    }
  }

  for (const id of existing.keys()) {
    if (seen.has(id)) continue
    await deleteSqliteSearchEntry(id)
    plaintextCache.delete(id)
  }
  return rows
}

type State = {
  searchResults: Message[]
  highlightedMessageId: MessageId | null
  searchQuery: string
  isSearching: boolean
  currentSearchToken: string | null

  searchMessages: (query: string, conversationId: string) => Promise<void>
  setHighlightedMessageId: (messageId: MessageId | null) => void
  clearSearch: () => void
}

export const useMessageSearchStore = createWithEqualityFn<State>((set, get) => ({
  searchResults: [],
  highlightedMessageId: null,
  searchQuery: '',
  isSearching: false,
  currentSearchToken: null,

  searchMessages: async (query, conversationId) => {
    if (!query.trim()) {
      set({ searchResults: [], isSearching: false, searchQuery: query })
      return
    }

    const normalizedQuery = query.toLowerCase()
    let token: string | null = null

    try {
      const sodium = await import('@lib/sodiumInitializer').then((m) => m.getSodium())
      token = sodium.to_hex(sodium.randombytes_buf(16))
      set({ searchQuery: query, isSearching: true, currentSearchToken: token })

      await syncConversationIndex(conversationId)
      const candidateIds = await querySqliteSearchIds(
        conversationId,
        normalizedQuery,
        SEARCH_CANDIDATE_LIMIT
      )
      const rawResults: DecryptedMessageRecord[] = await readSqliteMessagesByIds(candidateIds)

      const instants = await resolveOrderInstants(rawResults)
      const ordered = rawResults
        .map((row, i) => ({ row, instant: instants[i] ?? null }))
        .sort((a, b) => (a.instant ?? 0) - (b.instant ?? 0))

      const decryptedResults: Message[] = []
      for (const { row: msg } of ordered) {
        const id = String(msg.id)
        const plainText =
          plaintextCache.get(id) ?? (msg.content ? await decryptVaultText(msg.content) : null)
        if (!plainText || !plainText.toLowerCase().includes(normalizedQuery)) continue

        const instant = await openOrderInstant(msg)
        decryptedResults.push({
          ...msg,
          content: plainText,
          createdAt: new Date(instant ?? 0).toISOString()
        } as Message)
      }

      if (get().currentSearchToken === token) {
        set({ searchResults: decryptedResults, isSearching: false })
      }
    } catch (error) {
      logger.error('Iron Vault Search failed:', error)
      if (get().currentSearchToken === token) {
        set({ searchResults: [], isSearching: false })
      }
    }
  },

  setHighlightedMessageId: (messageId) => set({ highlightedMessageId: messageId }),

  clearSearch: () =>
    set({ searchResults: [], searchQuery: '', isSearching: false, highlightedMessageId: null })
}))
