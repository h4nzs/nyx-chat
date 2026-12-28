// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { createWithEqualityFn } from 'zustand/traditional'
import { decryptVaultText, decryptVaultTexts } from '@lib/shadowVaultDb'
import { resolveOrderInstants } from '@lib/localOrderKey'
import { openLocalFlags } from '@lib/localAtRest'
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
import { markPerf, measurePerf } from '@lib/perfMarks'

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
  for (const row of rows) seen.add(String(row.id))

  const changed = rows.filter((row) => existing.get(String(row.id)) !== searchRowFingerprint(row))
  if (changed.length > 0) {
    const viewFlags = await openLocalFlags(changed.map((row) => row.isViewOnce))
    const deleteFlags = await openLocalFlags(changed.map((row) => row.isDeletedLocal))
    const textIndexes: number[] = []
    const encryptedTexts: (string | null | undefined)[] = []
    changed.forEach((row, index) => {
      if (viewFlags[index] === true || deleteFlags[index] === true || !row.content) return
      textIndexes.push(index)
      encryptedTexts.push(row.content)
    })
    const decrypted = await decryptVaultTexts(encryptedTexts)
    const plainById = new Map<string, string>()
    textIndexes.forEach((rowIndex, i) => {
      const plain = decrypted[i]
      if (plain) plainById.set(String(changed[rowIndex]!.id), plain)
    })

    for (let rowIndex = 0; rowIndex < changed.length; rowIndex += 1) {
      const row = changed[rowIndex]!
      const id = String(row.id)
      const isHidden = viewFlags[rowIndex] === true || deleteFlags[rowIndex] === true
      const plainText = isHidden ? null : plainById.get(id)
      if (plainText) {
        await putSqliteSearchEntry({
          messageId: id,
          conversationId,
          fingerprint: searchRowFingerprint(row),
          content: plainText.toLowerCase()
        })
        plaintextCache.set(id, plainText)
      } else {
        if (existing.has(id)) await deleteSqliteSearchEntry(id)
        plaintextCache.delete(id)
      }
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
    markPerf('search:local:start')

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
      for (const { row: msg, instant } of ordered) {
        const id = String(msg.id)
        const plainText =
          plaintextCache.get(id) ?? (msg.content ? await decryptVaultText(msg.content) : null)
        if (!plainText || !plainText.toLowerCase().includes(normalizedQuery)) continue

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
    } finally {
      markPerf('search:local:end')
      measurePerf('search:local', 'search:local:start', 'search:local:end')
    }
  },

  setHighlightedMessageId: (messageId) => set({ highlightedMessageId: messageId }),

  clearSearch: () =>
    set({ searchResults: [], searchQuery: '', isSearching: false, highlightedMessageId: null })
}))
