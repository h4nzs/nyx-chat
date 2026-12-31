// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { create } from 'zustand'
import { readSealedJson, writeSealedJson } from '@lib/storage/sealedKv'
import {
  applyPinEntry,
  normalizePinnedEntriesByConversation,
  pruneExpiredPins,
  removePinEntry,
  type PinnedMessageEntry
} from '@lib/pinnedMessages'

const STORAGE_KEY = 'nyx_pinned_messages_v1'

interface PinnedMessagesState {
  hydrated: boolean
  byConversation: Record<string, PinnedMessageEntry[]>
  hydrate: () => Promise<void>
  applyPin: (conversationId: string, entry: PinnedMessageEntry) => Promise<void>
  unpin: (conversationId: string, messageId: string) => Promise<void>
  removeMessages: (conversationId: string, messageIds: readonly string[]) => Promise<void>
  clearConversation: (conversationId: string) => Promise<void>
  pruneExpired: (now?: number) => Promise<void>
  reset: () => void
}

let hydrationPromise: Promise<void> | null = null
let hydrateEpoch = 0
let writeChain: Promise<void> = Promise.resolve()

function persist(byConversation: Record<string, PinnedMessageEntry[]>): Promise<void> {
  const snapshot = byConversation
  writeChain = writeChain.then(() => writeSealedJson(STORAGE_KEY, snapshot)).catch(() => {})
  return writeChain
}

function replaceConversation(
  byConversation: Record<string, PinnedMessageEntry[]>,
  conversationId: string,
  entries: PinnedMessageEntry[]
): Record<string, PinnedMessageEntry[]> {
  const next = { ...byConversation }
  if (entries.length > 0) next[conversationId] = entries
  else delete next[conversationId]
  return next
}

export const usePinnedMessagesStore = create<PinnedMessagesState>((set, get) => ({
  hydrated: false,
  byConversation: {},

  hydrate: async () => {
    if (get().hydrated) return
    if (!hydrationPromise) {
      const epoch = hydrateEpoch
      const promise = (async () => {
        const raw = await readSealedJson<unknown>(STORAGE_KEY)
        if (epoch !== hydrateEpoch) return
        const normalized = normalizePinnedEntriesByConversation(raw)
        const now = Date.now()
        const next: Record<string, PinnedMessageEntry[]> = {}
        let pruned = false
        for (const [conversationId, entries] of Object.entries(normalized)) {
          const active = pruneExpiredPins(entries, now)
          if (active !== entries) pruned = true
          if (active.length > 0) next[conversationId] = active
        }
        set({ byConversation: next, hydrated: true })
        if (pruned) await persist(next)
      })().finally(() => {
        if (hydrationPromise === promise) hydrationPromise = null
      })
      hydrationPromise = promise
    }
    return hydrationPromise
  },

  applyPin: async (conversationId, entry) => {
    await get().hydrate()
    const current = get().byConversation[conversationId] ?? []
    const next = applyPinEntry(current, entry)
    if (next === current) return
    const byConversation = replaceConversation(get().byConversation, conversationId, next)
    set({ byConversation })
    await persist(byConversation)
  },

  unpin: async (conversationId, messageId) => {
    await get().hydrate()
    const current = get().byConversation[conversationId] ?? []
    const next = removePinEntry(current, messageId)
    if (next === current) return
    const byConversation = replaceConversation(get().byConversation, conversationId, next)
    set({ byConversation })
    await persist(byConversation)
  },

  removeMessages: async (conversationId, messageIds) => {
    if (messageIds.length === 0) return
    await get().hydrate()
    const current = get().byConversation[conversationId]
    if (!current || current.length === 0) return
    const ids = new Set(messageIds)
    const next = current.filter((entry) => !ids.has(entry.messageId))
    if (next.length === current.length) return
    const byConversation = replaceConversation(get().byConversation, conversationId, next)
    set({ byConversation })
    await persist(byConversation)
  },

  clearConversation: async (conversationId) => {
    await get().hydrate()
    if (!get().byConversation[conversationId]) return
    const byConversation = replaceConversation(get().byConversation, conversationId, [])
    set({ byConversation })
    await persist(byConversation)
  },

  pruneExpired: async (now = Date.now()) => {
    await get().hydrate()
    const current = get().byConversation
    let changed = false
    const next: Record<string, PinnedMessageEntry[]> = {}
    for (const [conversationId, entries] of Object.entries(current)) {
      const active = pruneExpiredPins(entries, now)
      if (active !== entries) changed = true
      if (active.length > 0) next[conversationId] = active
    }
    if (!changed) return
    set({ byConversation: next })
    await persist(next)
  },

  reset: () => {
    hydrateEpoch += 1
    hydrationPromise = null
    writeChain = Promise.resolve()
    set({ hydrated: false, byConversation: {} })
  }
}))
