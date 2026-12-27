// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { conversationFetch } from './conversationAuth'
import { ApiError } from './api'
import { RETRY_AFTER_MIN_MS } from './retryAfter'
import { usePresenceStore, type PresenceEvent, type PresenceMember } from '@store/presence'

interface SnapshotResponse {
  participants: PresenceMember[]
  online: string[]
  rev?: number
}

interface PollResponse {
  events: PresenceEvent[]
  online?: string[]
  rev?: number
}

interface ChannelEntry {
  refs: number
  stopped: boolean
  abort: AbortController
  loop: Promise<void>
}

const POLL_TIMEOUT_MS = 15_000
const RETRY_DELAY_MS = 2_000
const RATE_LIMITED_DELAY_MS = 30_000
const MAX_RETRY_DELAY_MS = 60_000
const MAX_RATE_LIMITED_DELAY_MS = 5 * 60_000
const entries = new Map<string, ChannelEntry>()

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function pathFor(conversationId: string, suffix = ''): string {
  return `/api/presence/${encodeURIComponent(conversationId)}${suffix}`
}

async function runLoop(conversationId: string, entry: ChannelEntry): Promise<void> {
  let lastRev: number | null = null
  let failures = 0

  while (!entry.stopped) {
    try {
      if (lastRev === null) {
        const snapshot = await conversationFetch<SnapshotResponse>(
          conversationId,
          pathFor(conversationId),
          {
            method: 'GET',
            timeoutMs: POLL_TIMEOUT_MS,
            viaOhttp: true,
            signal: entry.abort.signal
          }
        )
        if (entry.stopped) return
        usePresenceStore
          .getState()
          .applySnapshot(conversationId, snapshot.participants, snapshot.online)
        lastRev = typeof snapshot.rev === 'number' ? snapshot.rev : 0
      } else {
        const result: PollResponse = await conversationFetch<PollResponse>(
          conversationId,
          pathFor(conversationId, '/poll'),
          {
            method: 'POST',
            body: JSON.stringify({ since: lastRev }),
            timeoutMs: POLL_TIMEOUT_MS,
            viaOhttp: true,
            signal: entry.abort.signal
          }
        )
        if (entry.stopped) return
        if (Array.isArray(result.online))
          usePresenceStore.getState().applyOnline(conversationId, result.online)
        if (Array.isArray(result.events) && result.events.length > 0) {
          usePresenceStore.getState().applyEvents(conversationId, result.events)
        }
        if (typeof result.rev === 'number') lastRev = result.rev
      }
      failures = 0
    } catch (error) {
      if (entry.stopped) return
      failures += 1
      lastRev = null
      const limitedDelay =
        error instanceof ApiError && error.status === 429
          ? Math.min(
              Math.max(error.retryAfterMs ?? RATE_LIMITED_DELAY_MS, RETRY_AFTER_MIN_MS),
              MAX_RATE_LIMITED_DELAY_MS
            )
          : undefined
      const delay =
        limitedDelay ??
        Math.min(RETRY_DELAY_MS * 2 ** Math.min(failures - 1, 5), MAX_RETRY_DELAY_MS)
      await sleep(delay)
    }
  }
}

export function subscribeConversationPresence(conversationId: string): () => void {
  if (!conversationId || conversationId.startsWith('burner_')) return () => {}

  let entry = entries.get(conversationId)
  if (!entry) {
    const abort = new AbortController()
    const created: ChannelEntry = {
      refs: 0,
      stopped: false,
      abort,
      loop: Promise.resolve()
    }
    created.loop = runLoop(conversationId, created)
    entries.set(conversationId, created)
    entry = created
  }
  entry.refs += 1

  return () => {
    const current = entries.get(conversationId)
    if (!current) return
    current.refs -= 1
    if (current.refs > 0) return
    entries.delete(conversationId)
    current.stopped = true
    current.abort.abort()
    usePresenceStore.getState().removeChannel(conversationId)
    void conversationFetch(conversationId, pathFor(conversationId, '/away'), {
      method: 'POST',
      body: '{}',
      timeoutMs: 2_000,
      viaOhttp: true
    }).catch(() => {})
  }
}

export function sendConversationTyping(conversationId: string, isTyping: boolean): void {
  if (!entries.has(conversationId)) return
  void conversationFetch(conversationId, pathFor(conversationId, '/typing'), {
    method: 'POST',
    body: JSON.stringify({ isTyping }),
    timeoutMs: 5_000,
    viaOhttp: true
  }).catch(() => {})
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    for (const [conversationId, entry] of entries) {
      if (entry.stopped) continue
      entry.stopped = true
      entry.abort.abort()
      usePresenceStore.getState().removeChannel(conversationId)
      void conversationFetch(conversationId, pathFor(conversationId, '/away'), {
        method: 'POST',
        body: '{}',
        timeoutMs: 2_000,
        viaOhttp: true
      }).catch(() => {})
    }
    entries.clear()
  })
}
