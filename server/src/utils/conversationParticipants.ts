// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * Proof that "this person is a participant of THAT conversation", derived by the
 * server, per conversation.
 *
 * A 1:1 conversation in NYX has no roster on the server: `Conversation` does not
 * store participants, `Message.senderId` is NULL (sealed sender), and a
 * `UserHiddenConversation` row is written only for a recipient that sends a
 * delivery token — while the client does NOT send `targetDeliveryTokens` for 1:1
 * (`web/src/store/message.ts` fills them for groups only). Gates that used a
 * global peer list were therefore always empty for 1:1 and for the group
 * creator: typing died and 1:1 session-key recovery was silently refused.
 *
 * The proofs the server actually holds per conversation, cheapest first:
 *
 *   1. a `UserHiddenConversation` row the target itself proved (`verifiedByTarget`)
 *      — token-first group members, including invited members once their client
 *      uses the token. An invite-created row alone is NOT proof;
 *   2. a `ReceiptBatch` row (docs/44 A) — `readerTag` is the server-derived
 *      opaque tag (`conversationScopedTag(conversationId, userId)`), so
 *      membership can be checked without storing a raw userId;
 *   3. a `SessionKey` for that user's device in this conversation — this is what
 *      makes 1:1 key recovery work even when the recipient never sent a receipt
 *      (the case where B sends first and A cannot decrypt yet).
 *
 * None of them comes from a client declaration, and all are scoped to
 * `conversationId` — so a realtime event cannot be used to spray arbitrary ids
 * or another conversation.
 *
 * Both fallback proofs are resolved with ONE batched query per table, whatever
 * the candidate count. The previous per-candidate loop stopped after eight
 * candidates and dropped the rest, so a send to a larger group could answer 201
 * while relaying to fewer people than the sender listed.
 *
 * Honest limit: this proves membership, not "this message was sent to them".
 * For view-once messages the recipient list is recorded in Redis
 * (docs/44 §44.7), so a participant absent from that list is refused; a message
 * whose list is gone (Redis restart) falls back to membership proof only.
 */

import { conversationScopedTag } from './atRestSecrets.js'
import {
  filterConversationMembers,
  type ConversationMembershipLookup,
} from './routingIdentity.js'

export interface ParticipantReceiptLookup {
  findMany(args: {
    where: Record<string, unknown>
    select: { readerTag?: boolean }
  }): Promise<Array<{ readerTag?: string | null }>>
}

export interface ParticipantSessionKeyLookup {
  findMany(args: {
    where: Record<string, unknown>
    select?: Record<string, unknown>
  }): Promise<Array<{ device?: { userId?: string | null } | null }>>
}

export interface ConversationParticipantDb extends ConversationMembershipLookup {
  receiptBatch: ParticipantReceiptLookup
  sessionKey: ParticipantSessionKeyLookup
}

function isCandidate(userId: unknown): userId is string {
  return typeof userId === 'string' && userId.length > 0 && userId.length <= 64
}

/**
 * Fallback proof for many candidates in two queries (one per table).
 *
 * Membership rows are resolved by the caller (it may already hold a roster), so
 * this only answers "who has a receipt or a device session key here".
 */
async function proveByReceiptOrSessionKey(
  db: ConversationParticipantDb,
  conversationId: string,
  userIds: readonly string[],
): Promise<Set<string>> {
  if (userIds.length === 0) return new Set()

  const tagToUser = new Map<string, string>()
  for (const userId of userIds) {
    tagToUser.set(conversationScopedTag(conversationId, userId), userId)
  }

  const [receipts, sessionKeys] = await Promise.all([
    db.receiptBatch.findMany({
      where: { conversationId, readerTag: { in: Array.from(tagToUser.keys()) } },
      select: { readerTag: true },
    }),
    db.sessionKey.findMany({
      where: { conversationId, device: { userId: { in: Array.from(userIds) } } },
      select: { device: { select: { userId: true } } },
    }),
  ])

  const proven = new Set<string>()
  for (const row of receipts) {
    const userId = row.readerTag ? tagToUser.get(row.readerTag) : undefined
    if (userId) proven.add(userId)
  }
  for (const row of sessionKeys) {
    const userId = row.device?.userId
    if (typeof userId === 'string') proven.add(userId)
  }
  return proven
}

/**
 * Membership proof for ONE user in ONE conversation.
 * Used directly by gates that only have one candidate
 * (`session:fulfill_response`, view-once notification target).
 * Fail-closed: a database error means "not a participant".
 */
export async function isConversationParticipant(
  db: ConversationParticipantDb,
  conversationId: string,
  userId: unknown,
): Promise<boolean> {
  if (!isCandidate(userId) || !conversationId) return false
  try {
    const members = await filterConversationMembers(db, conversationId, [userId], {
      verifiedOnly: true,
    })
    if (members.length > 0) return true
    const proven = await proveByReceiptOrSessionKey(db, conversationId, [userId])
    return proven.has(userId)
  } catch {
    return false
  }
}

/**
 * Filter a target list down to participants of the conversation named in the
 * payload. One membership query for every target (or the roster the caller
 * already read), then one batched query per fallback table for the rest.
 *
 * Database errors are ALLOWED to propagate — a send must fail visibly, not
 * answer 201 without a relay.
 */
export async function filterConversationParticipants(
  db: ConversationParticipantDb,
  conversationId: string,
  userIds: unknown[],
  provenMembers?: ReadonlySet<string>,
): Promise<string[]> {
  const wanted = Array.from(new Set(userIds.filter(isCandidate)))
  if (wanted.length === 0 || !conversationId) return []

  const members = new Set<string>(
    provenMembers ? wanted.filter((userId) => provenMembers.has(userId)) : [],
  )
  const memberCandidates = wanted.filter((userId) => !members.has(userId))
  if (memberCandidates.length > 0) {
    const rows = await filterConversationMembers(db, conversationId, memberCandidates, {
      verifiedOnly: true,
    })
    for (const userId of rows) members.add(userId)
  }

  const pending = wanted.filter((userId) => !members.has(userId))
  const proven = await proveByReceiptOrSessionKey(db, conversationId, pending)
  return wanted.filter((userId) => members.has(userId) || proven.has(userId))
}
