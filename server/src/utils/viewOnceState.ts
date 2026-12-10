// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 §44.7] View-once recipient and open state lives in Redis, not in
 * Postgres.
 *
 * Two sets per message, both keyed by `conversationScopedTag(conversationId,
 * userId)` — the peppered HMAC used elsewhere, never a raw user id:
 *
 *   viewonce:{messageId}:recipients   who the message was relayed to
 *   viewonce:{messageId}:opened       who has opened it
 *
 * The recipient set is written once at send time and the opened set grows as
 * readers open. A group message is deleted when the two sets are the same size;
 * a 1:1 message is still deleted on first open. Both keys expire with the
 * message (`expiresAt` plus a short grace), so no sweeper is needed.
 *
 * Privacy properties are unchanged from the Postgres version: the server
 * already knows the relay target list at send time, the tags are
 * conversation-scoped and irreversible, and the client-supplied list is still
 * filtered through the server's participant proof.
 *
 * Durability is deliberately weaker: Redis is a cache here, not the system of
 * record. Losing the sets (restart, eviction) can let a reader open a view-once
 * message twice, and can leave a group message until `expiresAt` instead of
 * being deleted early. It never deletes a message that nobody opened, so the
 * failure mode is degradation, not data loss.
 */

import { MAX_MESSAGE_TTL_SECONDS } from '@nyx/shared';
import { conversationScopedTag } from './atRestSecrets.js';
import {
  filterConversationParticipants,
  type ConversationParticipantDb,
} from './conversationParticipants.js';

/** Extra time a state key outlives its message, so a late open still counts. */
export const VIEW_ONCE_GRACE_SECONDS = 60 * 60

export const MAX_VIEW_ONCE_TTL_SECONDS = MAX_MESSAGE_TTL_SECONDS + VIEW_ONCE_GRACE_SECONDS

/**
 * The Redis surface used here, declared loosely so the real client and a
 * minimal Map-backed fake both fit without casting.
 */
/**
 * A MULTI/EXEC queue. Writes and reads that belong together go through one
 * round trip, so a failed second call cannot leave a key without a TTL.
 */
export interface ViewOnceMulti {
  sAdd(key: string, members: string[]): ViewOnceMulti
  sIsMember(key: string, member: string): ViewOnceMulti
  sCard(key: string): ViewOnceMulti
  expire(key: string, seconds: number): ViewOnceMulti
  exec(): Promise<unknown>
}

export interface ViewOnceRedisClient {
  sAdd(key: string, members: string[]): Promise<number | boolean>
  sIsMember(key: string, member: string): Promise<number | boolean>
  sCard(key: string): Promise<number | boolean>
  exists(key: string): Promise<number | boolean>
  expire(key: string, seconds: number): Promise<number | boolean>
  ttl(key: string): Promise<number | boolean>
  multi(): ViewOnceMulti
}

/** Replies of `exec()`, whatever shape the client returns. */
function replies(result: unknown): readonly unknown[] {
  return Array.isArray(result) ? result : []
}

export function viewOnceRecipientsKey(messageId: string): string {
  return `viewonce:${messageId}:recipients`
}

export function viewOnceOpenedKey(messageId: string): string {
  return `viewonce:${messageId}:opened`
}

/**
 * Seconds until a state key may be dropped. Clamped to one hour on the low side
 * (a message about to expire still needs its state for the open in flight) and
 * to 14 days plus grace on the high side, so a bad `expiresAt` cannot create a
 * permanent key.
 */
export function viewOnceTtlSeconds(expiresAt?: Date | null): number {
  const remaining = expiresAt ? Math.ceil((expiresAt.getTime() - Date.now()) / 1000) : 0
  if (!Number.isFinite(remaining) || remaining <= 0) return MAX_VIEW_ONCE_TTL_SECONDS
  return Math.min(remaining + VIEW_ONCE_GRACE_SECONDS, MAX_VIEW_ONCE_TTL_SECONDS)
}

/**
 * Record the verified recipients of one view-once message.
 *
 * @returns number of tags written (0 = no valid recipients). Callers treat a
 *          failure as non-fatal: the message is already stored and relayed, and
 *          without this list it simply lives until `expiresAt`.
 */
export async function recordViewOnceRecipients(
  redis: ViewOnceRedisClient,
  db: ConversationParticipantDb,
  opts: {
    conversationId: string
    messageId: string
    /** Absent on token-only send: the account must not be resolved. */
    senderId?: string
    /** Opaque reader tag of the sender, used instead of `senderId`. */
    senderTag?: string
    recipients: readonly unknown[]
    expiresAt?: Date | null
  }
): Promise<number> {
  const { conversationId, messageId, senderId, senderTag, recipients, expiresAt } = opts
  if (!conversationId || !messageId || recipients.length === 0) return 0

  // Only ids that pass the server's participant proof are recorded; the sender
  // never "opens" their own message, so dropping it lets the count complete.
  const verified = await filterConversationParticipants(
    db,
    conversationId,
    senderId ? recipients.filter((id) => id !== senderId) : recipients.slice()
  )
  if (verified.length === 0) return 0

  const tags = Array.from(new Set(verified))
    .map((userId) => conversationScopedTag(conversationId, userId))
    .filter((tag) => tag !== senderTag)
  if (tags.length === 0) return 0
  const key = viewOnceRecipientsKey(messageId)
  // One MULTI: the set is never written without its TTL.
  await redis.multi().sAdd(key, tags).expire(key, viewOnceTtlSeconds(expiresAt)).exec()
  return tags.length
}

/**
 * [AUDIT PASS 3 — N3-01] Was this user actually a relay target of the message?
 *
 * @returns `true`/`false` when the recipient set is known, `null` for a message
 *          without one (legacy, or Redis lost the key) — the caller then falls
 *          back to the membership check alone.
 */
export async function isAddressedViewOnceRecipient(
  redis: ViewOnceRedisClient,
  opts: { messageId: string; conversationId: string; userId?: string; readerTag?: string }
): Promise<boolean | null> {
  const { messageId, conversationId, userId, readerTag } = opts
  if (!messageId || !conversationId || (!userId && !readerTag)) return null

  const key = viewOnceRecipientsKey(messageId)
  if (Number(await redis.exists(key)) === 0) return null
  const tag = readerTag ?? conversationScopedTag(conversationId, userId!)
  return Number(await redis.sIsMember(key, tag)) > 0
}

/**
 * Mark one reader as having opened the message and report whether every
 * recorded recipient has now opened it. The caller deletes the message in that
 * case (group) or on the first open (1:1).
 */
export async function markViewOnceOpened(
  redis: ViewOnceRedisClient,
  opts: {
    messageId: string
    conversationId: string
    userId?: string
    readerTag?: string
    expiresAt?: Date | null
  }
): Promise<{ recipients: number; opened: number; allOpened: boolean }> {
  const { messageId, conversationId, userId, readerTag, expiresAt } = opts
  const tag = readerTag ?? conversationScopedTag(conversationId, userId!)
  const openedKey = viewOnceOpenedKey(messageId)
  const recipientsKey = viewOnceRecipientsKey(messageId)
  if (!userId && !readerTag) return { recipients: 0, opened: 0, allOpened: false }

  const recipientsTtl = Number(await redis.ttl(recipientsKey))
  const ttl = recipientsTtl > 0
    ? Math.min(recipientsTtl, MAX_VIEW_ONCE_TTL_SECONDS)
    : viewOnceTtlSeconds(expiresAt)
  // Add, expire and count in one MULTI, so the counts cannot race another open.
  const result = await redis
    .multi()
    .sAdd(openedKey, [tag])
    .expire(openedKey, ttl)
    .sCard(recipientsKey)
    .sCard(openedKey)
    .exec()
  const counts = replies(result)
  const recipients = Number(counts[2] ?? 0)
  const opened = Number(counts[3] ?? 0)
  // No recipient set (legacy message, or Redis lost it): never guess that
  // everyone opened. Group messages then wait for `expiresAt`.
  return { recipients, opened, allOpened: recipients > 0 && opened >= recipients }
}

/**
 * Which of these messages the reader has already opened. Used by the history
 * endpoint to blank the content for that reader only.
 */
export async function openedViewOnceIds(
  redis: ViewOnceRedisClient,
  opts: { conversationId: string; userId?: string; readerTag?: string; messageIds: readonly string[] }
): Promise<Set<string>> {
  const { conversationId, userId, readerTag, messageIds } = opts
  const opened = new Set<string>()
  if (messageIds.length === 0) return opened
  if (!userId && !readerTag) return opened

  const tag = readerTag ?? conversationScopedTag(conversationId, userId!)
  // One pipeline instead of one round trip per message: a 100-message history
  // used to make 100 calls.
  const multi = redis.multi()
  for (const messageId of messageIds) multi.sIsMember(viewOnceOpenedKey(messageId), tag)
  const results = replies(await multi.exec())
  messageIds.forEach((messageId, index) => {
    if (Number(results[index]) === 1) opened.add(messageId)
  })
  return opened
}
