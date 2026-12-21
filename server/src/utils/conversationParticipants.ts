// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Membership proof, cheapest first: verified membership row → receipt batch → device session key. Never a client declaration.

import { conversationScopedTag } from './atRestSecrets.js'
import { filterConversationMembers, type ConversationMembershipLookup } from './routingIdentity.js'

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

// Fallback proof in one query per table, whatever the candidate count.
async function proveByReceiptOrSessionKey(
  db: ConversationParticipantDb,
  conversationId: string,
  userIds: readonly string[]
): Promise<Set<string>> {
  if (userIds.length === 0) return new Set()

  const tagToUser = new Map<string, string>()
  for (const userId of userIds) {
    tagToUser.set(conversationScopedTag(conversationId, userId), userId)
  }

  const [receipts, sessionKeys] = await Promise.all([
    db.receiptBatch.findMany({
      where: { conversationId, readerTag: { in: Array.from(tagToUser.keys()) } },
      select: { readerTag: true }
    }),
    db.sessionKey.findMany({
      where: { conversationId, device: { userId: { in: Array.from(userIds) } } },
      select: { device: { select: { userId: true } } }
    })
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

// Fail-closed: a database error means "not a participant".
export async function isConversationParticipant(
  db: ConversationParticipantDb,
  conversationId: string,
  userId: unknown
): Promise<boolean> {
  if (!isCandidate(userId) || !conversationId) return false
  try {
    const members = await filterConversationMembers(db, conversationId, [userId], {
      verifiedOnly: true
    })
    if (members.length > 0) return true
    const proven = await proveByReceiptOrSessionKey(db, conversationId, [userId])
    return proven.has(userId)
  } catch {
    return false
  }
}

// An invite row is a delivery address: it is written only by an authenticated group member
// on invite/create and is enough to route group keys for onboarding, never to send or write metadata.
export async function hasConversationMembership(
  db: ConversationMembershipLookup,
  conversationId: string,
  userId: unknown
): Promise<boolean> {
  if (!isCandidate(userId) || !conversationId) return false
  try {
    const members = await filterConversationMembers(db, conversationId, [userId])
    return members.includes(userId)
  } catch {
    return false
  }
}

// Database errors propagate: a send must fail, not answer 201 without a relay.
export async function filterConversationParticipants(
  db: ConversationParticipantDb,
  conversationId: string,
  userIds: unknown[],
  provenMembers?: ReadonlySet<string>
): Promise<string[]> {
  const wanted = Array.from(new Set(userIds.filter(isCandidate)))
  if (wanted.length === 0 || !conversationId) return []

  const members = new Set<string>(
    provenMembers ? wanted.filter((userId) => provenMembers.has(userId)) : []
  )
  const memberCandidates = wanted.filter((userId) => !members.has(userId))
  if (memberCandidates.length > 0) {
    const rows = await filterConversationMembers(db, conversationId, memberCandidates, {
      verifiedOnly: true
    })
    for (const userId of rows) members.add(userId)
  }

  const pending = wanted.filter((userId) => !members.has(userId))
  const proven = await proveByReceiptOrSessionKey(db, conversationId, pending)
  return wanted.filter((userId) => members.has(userId) || proven.has(userId))
}
