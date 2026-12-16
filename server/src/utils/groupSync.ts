// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { evaluateMemberToken, hashGroupToken, type MemberTokenStatus } from './groupTokens.js'

export interface SyncConversationRow {
  id: string
  createdAt?: Date
  updatedAt?: Date
  groupState?: {
    encryptedMetadata?: string | null
    groupEpoch?: number | null
    groupTokenExpiresAt?: Date | null
  } | null
}

export interface SyncDb {
  userHiddenConversation: {
    findMany(args: {
      where: { tokenHash: { in: string[] } }
      select?: Record<string, boolean>
    }): Promise<
      Array<{
        id: string
        conversationId: string
        tokenEpoch: number
        expiresAt: Date
        tokenHash: string
      }>
    >
  }
  conversation: {
    findMany(args: {
      where: { id: { in: string[] } }
      select?: Record<string, unknown>
    }): Promise<SyncConversationRow[]>
  }
}

export interface SyncMembership {
  index: number
  status: MemberTokenStatus
  conversationId: string
  epoch: number
  expiresAt: Date
}

export interface SyncResolution {
  memberships: SyncMembership[]
  conversations: SyncConversationRow[]
  unknown: number
  stale: number
  truncated: boolean
}

// Cap 200 tokens: the same endpoint is reachable through a 64 KB OHTTP body.
export const MAX_SYNC_TOKENS = 200

export async function resolveSyncMemberships(
  db: SyncDb,
  tokens: readonly string[],
  now: Date = new Date()
): Promise<SyncResolution> {
  const submitted = tokens.slice(0, MAX_SYNC_TOKENS)
  // Report the truncation: a client sending 500 tokens must know only 200 were answered.
  const truncated = tokens.length > submitted.length
  if (submitted.length === 0) {
    return { memberships: [], conversations: [], unknown: 0, stale: 0, truncated }
  }

  // index must point at the client's ORIGINAL token array, not the deduped one.
  const hashToIndexes = new Map<string, number[]>()
  submitted.forEach((token, index) => {
    const hash = hashGroupToken(token)
    const list = hashToIndexes.get(hash) ?? []
    list.push(index)
    hashToIndexes.set(hash, list)
  })

  const rows = await db.userHiddenConversation.findMany({
    where: { tokenHash: { in: [...hashToIndexes.keys()] } },
    select: { id: true, conversationId: true, tokenEpoch: true, expiresAt: true, tokenHash: true }
  })

  const conversationIds = [...new Set(rows.map((row) => row.conversationId))]
  const conversations =
    conversationIds.length === 0
      ? []
      : await db.conversation.findMany({
          where: { id: { in: conversationIds } },
          select: {
            id: true,
            createdAt: true,
            updatedAt: true,
            groupState: {
              select: {
                encryptedMetadata: true,
                groupEpoch: true,
                groupTokenExpiresAt: true
              }
            }
          }
        })

  const byId = new Map(conversations.map((conversation) => [conversation.id, conversation]))
  const memberships: SyncMembership[] = []
  const knownHashes = new Set<string>()
  let stale = 0

  for (const row of rows) {
    const conversation = byId.get(row.conversationId)
    if (!conversation) continue
    knownHashes.add(row.tokenHash)
    const status = evaluateMemberToken(row, conversation.groupState?.groupEpoch ?? 0, now)
    if (status === 'stale') stale += 1
    for (const index of hashToIndexes.get(row.tokenHash) ?? []) {
      memberships.push({
        index,
        status,
        conversationId: row.conversationId,
        epoch: conversation.groupState?.groupEpoch ?? 0,
        expiresAt: new Date(row.expiresAt)
      })
    }
  }

  memberships.sort((a, b) => a.index - b.index)
  const readableConversationIds = new Set(
    memberships
      .filter((membership) => membership.status !== 'stale')
      .map((membership) => membership.conversationId)
  )

  return {
    memberships,
    conversations: conversations.filter((conversation) =>
      readableConversationIds.has(conversation.id)
    ),
    unknown: hashToIndexes.size - knownHashes.size,
    stale,
    truncated
  }
}
