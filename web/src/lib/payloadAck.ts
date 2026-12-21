// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { conversationFetch } from './conversationAuth'

export const PAYLOAD_ACK_FLUSH_MS = 2000

const FLUSH_TIMEOUT_MS = 5000

const highestAcked = new Map<string, number>()
const pendingSeq = new Map<string, number>()
const historyComplete = new Set<string>()
let timer: ReturnType<typeof setTimeout> | null = null

function asSeq(value: number | string | null | undefined): number | null {
  const parsed = typeof value === 'string' ? Number(value) : value
  if (typeof parsed !== 'number' || !Number.isFinite(parsed) || parsed <= 0) return null
  return Math.floor(parsed)
}

function schedule(): void {
  if (timer) return
  timer = setTimeout(() => {
    timer = null
    void flushPayloadAcks()
  }, PAYLOAD_ACK_FLUSH_MS)
}

export function markPayloadHistoryComplete(conversationId: string): void {
  if (!conversationId) return
  historyComplete.add(conversationId)
  if ((pendingSeq.get(conversationId) ?? 0) > 0) schedule()
}

export function markPayloadHistoryIncomplete(conversationId: string): void {
  if (!conversationId) return
  historyComplete.delete(conversationId)
  pendingSeq.delete(conversationId)
}

export function notePayloadAcked(
  conversationId: string,
  seq: number | string | null | undefined
): void {
  if (!conversationId) return
  const value = asSeq(seq)
  if (value === null) return
  if (value <= (highestAcked.get(conversationId) ?? 0)) return
  if (value <= (pendingSeq.get(conversationId) ?? 0)) return
  pendingSeq.set(conversationId, value)
  if (historyComplete.has(conversationId)) schedule()
}

export async function flushPayloadAcks(): Promise<void> {
  const queued = Array.from(pendingSeq).filter(([conversationId]) =>
    historyComplete.has(conversationId)
  )
  for (const [conversationId] of queued) pendingSeq.delete(conversationId)

  await Promise.all(
    queued.map(async ([conversationId, seq]) => {
      try {
        await conversationFetch(
          conversationId,
          `/api/messages/${encodeURIComponent(conversationId)}/ack`,
          {
            method: 'POST',
            body: JSON.stringify({ ackedSeq: seq }),
            timeoutMs: FLUSH_TIMEOUT_MS,
            viaOhttp: true
          }
        )
        highestAcked.set(conversationId, seq)
      } catch {}
    })
  )
}

export function resetPayloadAckState(): void {
  highestAcked.clear()
  pendingSeq.clear()
  historyComplete.clear()
  if (timer) clearTimeout(timer)
  timer = null
}
