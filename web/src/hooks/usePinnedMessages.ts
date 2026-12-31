// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useMemo, useState } from 'react'
import type { Message } from '@nyx/shared'
import { isPinExpired, type PinnedMessageEntry } from '@lib/pinnedMessages'
import { subscribeExpiryClock } from '@lib/expiryClock'
import { shadowVault } from '@lib/shadowVaultDb'
import { usePinnedMessagesStore } from '@store/pinnedMessages'

const EMPTY_ENTRIES: PinnedMessageEntry[] = []

export interface ResolvedPinnedMessage extends PinnedMessageEntry {
  message?: Message
}

export function usePinnedMessages(
  conversationId: string,
  messages: readonly Message[]
): ResolvedPinnedMessage[] {
  const entries = usePinnedMessagesStore(
    (state) => state.byConversation[conversationId] ?? EMPTY_ENTRIES
  )
  const [now, setNow] = useState(() => Date.now())
  const [missing, setMissing] = useState<Record<string, Message | null>>({})

  useEffect(() => {
    void usePinnedMessagesStore.getState().hydrate()
  }, [])

  useEffect(() => subscribeExpiryClock(() => setNow(Date.now())), [])

  const active = useMemo(() => entries.filter((entry) => !isPinExpired(entry, now)), [entries, now])

  useEffect(() => {
    if (entries.length !== active.length) {
      void usePinnedMessagesStore.getState().pruneExpired(now)
    }
  }, [active.length, entries.length, now])

  const messagesById = useMemo(
    () => new Map(messages.map((message) => [String(message.id), message])),
    [messages]
  )

  const missingIds = useMemo(
    () =>
      active
        .map((entry) => entry.messageId)
        .filter((messageId) => !messagesById.has(messageId) && !(messageId in missing)),
    [active, messagesById, missing]
  )

  useEffect(() => {
    if (missingIds.length === 0) return
    let cancelled = false
    void Promise.all(
      missingIds.map(async (messageId) => {
        try {
          const message = await shadowVault.getMessage(messageId)
          return [messageId, message] as const
        } catch {
          return [messageId, null] as const
        }
      })
    ).then((results) => {
      if (cancelled) return
      setMissing((previous) => {
        const next = { ...previous }
        for (const [messageId, message] of results) next[messageId] = message
        return next
      })
    })
    return () => {
      cancelled = true
    }
  }, [missingIds])

  return useMemo(
    () =>
      active.map((entry) => ({
        ...entry,
        message: messagesById.get(entry.messageId) ?? missing[entry.messageId] ?? undefined
      })),
    [active, messagesById, missing]
  )
}
