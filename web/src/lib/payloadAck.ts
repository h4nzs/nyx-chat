// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 M] Deliver-then-delete payloads, client side.
 *
 * The client declares "I persisted every message up to `seq`" with a
 * token-authenticated `POST /api/messages/:conversationId/ack`. The server
 * erases ciphertext only when EVERY member has declared the same, so this file
 * is intentionally conservative:
 *
 *   - nothing is acknowledged before the history sync has reached the end of
 *     the server window (`markPayloadHistoryComplete`); a capped backfill keeps
 *     the floor where it is, and the floor is fail-closed;
 *   - the value is monotonic per conversation, and a lower value is never sent;
 *   - acks are batched for one short delay, so a long scroll posts one request,
 *     not one per message;
 *   - a failed ack is dropped (never retried in a loop): content is never
 *     deleted without a recorded ack, and the next sync declares it again.
 */

import { conversationFetch } from './conversationAuth';

/** One request per burst of incoming/history messages. */
export const PAYLOAD_ACK_FLUSH_MS = 2000;

const FLUSH_TIMEOUT_MS = 5000;

/** Highest seq this client has declared per conversation. */
const highestAcked = new Map<string, number>();
/** Highest seq waiting to be declared. */
const pendingSeq = new Map<string, number>();
/** Conversations whose history sync reached the end of the server window. */
const historyComplete = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;

function asSeq(value: number | string | null | undefined): number | null {
  const parsed = typeof value === 'string' ? Number(value) : value;
  if (typeof parsed !== 'number' || !Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.floor(parsed);
}

function schedule(): void {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    void flushPayloadAcks();
  }, PAYLOAD_ACK_FLUSH_MS);
}

/**
 * Mark a conversation as fully synced. The client may only claim "up to N"
 * after this, so a partial backfill can never erase older payloads.
 */
export function markPayloadHistoryComplete(conversationId: string): void {
  if (!conversationId) return;
  historyComplete.add(conversationId);
  if ((pendingSeq.get(conversationId) ?? 0) > 0) schedule();
}

/**
 * Mark a conversation as not fully readable: some message in it failed to
 * decrypt. The floor must stay below that message, or its ciphertext is erased
 * before the key is repaired and the 14-day heal window is lost. Deleting the
 * conversation from `historyComplete` is what holds every later ack back.
 */
export function markPayloadHistoryIncomplete(conversationId: string): void {
  if (!conversationId) return;
  historyComplete.delete(conversationId);
  pendingSeq.delete(conversationId);
}

/**
 * Note that a message with this seq is now stored locally. The ack is sent
 * later, once, and only for a conversation whose history is complete.
 */
export function notePayloadAcked(conversationId: string, seq: number | string | null | undefined): void {
  if (!conversationId) return;
  const value = asSeq(seq);
  if (value === null) return;
  if (value <= (highestAcked.get(conversationId) ?? 0)) return;
  if (value <= (pendingSeq.get(conversationId) ?? 0)) return;
  pendingSeq.set(conversationId, value);
  if (historyComplete.has(conversationId)) schedule();
}

/** Send every queued ack. Safe to call more than once. */
export async function flushPayloadAcks(): Promise<void> {
  const queued = Array.from(pendingSeq).filter(([conversationId]) => historyComplete.has(conversationId));
  for (const [conversationId] of queued) pendingSeq.delete(conversationId);

  await Promise.all(queued.map(async ([conversationId, seq]) => {
    try {
      await conversationFetch(conversationId, `/api/messages/${encodeURIComponent(conversationId)}/ack`, {
        method: 'POST',
        body: JSON.stringify({ ackedSeq: seq }),
        timeoutMs: FLUSH_TIMEOUT_MS,
      });
      highestAcked.set(conversationId, seq);
    } catch {
      // Dropped on purpose: the ack is not recorded, so nothing is erased. The
      // next sync or incoming message declares the newer value again.
    }
  }));
}

/** Test helper: forget every in-memory ack. */
export function resetPayloadAckState(): void {
  highestAcked.clear();
  pendingSeq.clear();
  historyComplete.clear();
  if (timer) clearTimeout(timer);
  timer = null;
}
