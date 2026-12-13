// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 §44.23 N4] Accept-before-deliver state for a 1:1 first contact.
 *
 * One row per (conversation, recipient). The recipient column is the sealed
 * routing identity, so the server compares one deterministic value and a dump
 * still holds no plaintext account id. A conversation without a request row is
 * not gated: groups never get one, and the creator's own row is never created.
 *
 * The state gates three things and nothing else:
 *   - relay/push: a PENDING or DECLINED recipient is not a delivery target;
 *   - history: the recipient reads an empty page plus the state until ACCEPTED;
 *   - send: a recipient cannot write in a conversation it has not accepted.
 *
 * No new rate limit is added. The existing per-token send bucket keeps counting
 * a held message, so holding cannot be used to send more than the limit.
 */

import type { MessageRequestStatus } from '@prisma/client'
import { routingCandidates } from './routingIdentity.js'

/** One definition: the generated Prisma enum, never a hand-written copy. */
export type MessageRequestState = MessageRequestStatus

export interface MessageRequestDb {
  messageRequest: {
    findFirst(args: {
      where: { conversationId: string; userId: { in: string[] } }
      select: { status: true }
    }): Promise<{ status: MessageRequestState } | null>
    createMany(args: {
      data: Array<{ conversationId: string; userId: string; status?: MessageRequestState }>
      skipDuplicates?: boolean
    }): Promise<unknown>
    updateMany(args: {
      where: { conversationId: string; userId: { in: string[] }; status?: MessageRequestState }
      data: { status: MessageRequestState; updatedAt: Date }
    }): Promise<{ count: number }>
  }
}

/**
 * Create the PENDING rows for a new 1:1 conversation. `inviteeIds` never
 * contains the creator; a group call site simply does not call this.
 */
export async function createMessageRequests(
  db: MessageRequestDb,
  conversationId: string,
  inviteeIds: readonly string[]
): Promise<void> {
  const unique = Array.from(new Set(inviteeIds.filter((id) => typeof id === 'string' && id.length > 0)))
  if (unique.length === 0) return
  const data = await Promise.all(unique.map(async (id) => ({
    conversationId,
    userId: await sealedCandidate(id),
    status: 'PENDING' as const,
  })))
  await db.messageRequest.createMany({ data, skipDuplicates: true })
}

/** State of this account's request in the conversation, or `null` if ungated. */
export async function messageRequestState(
  db: MessageRequestDb,
  conversationId: string,
  userId: string
): Promise<MessageRequestState | null> {
  const row = await db.messageRequest.findFirst({
    where: { conversationId, userId: { in: await routingCandidates(userId) } },
    select: { status: true },
  })
  return row?.status ?? null
}

/**
 * Move the request to a final state. Returns false when no row matched, so the
 * route can answer 404 instead of pretending it accepted something.
 */
export async function setMessageRequestState(
  db: MessageRequestDb,
  conversationId: string,
  userId: string,
  status: MessageRequestState
): Promise<boolean> {
  const result = await db.messageRequest.updateMany({
    where: { conversationId, userId: { in: await routingCandidates(userId) } },
    data: { status, updatedAt: new Date() },
  })
  return result.count > 0
}

/**
 * Apply one accept/decline decision for the account.
 *
 * Accept also raises `verifiedByTarget` on the membership row: the decision is
 * proof the target engaged, and the push gate (docs/44 §44.16.9) reads that
 * flag. Decline touches the request row only — it must not prove the row.
 *
 * Returns false when no request row matched, so the route can answer 404.
 */
export async function decideMessageRequest(
  db: MessageRequestDb & {
    userHiddenConversation: {
      updateMany(args: {
        where: { conversationId: string; userId: { in: string[] } }
        data: { verifiedByTarget: boolean }
      }): Promise<{ count: number }>
    }
  },
  input: { conversationId: string; userId: string; decision: 'accept' | 'decline' }
): Promise<boolean> {
  const status: MessageRequestState = input.decision === 'accept' ? 'ACCEPTED' : 'DECLINED'
  const changed = await setMessageRequestState(db, input.conversationId, input.userId, status)
  if (!changed) return false
  if (input.decision === 'accept') {
    await db.userHiddenConversation.updateMany({
      where: { conversationId: input.conversationId, userId: { in: await routingCandidates(input.userId) } },
      data: { verifiedByTarget: true },
    })
  }
  return true
}

async function sealedCandidate(userId: string): Promise<string> {
  const candidates = await routingCandidates(userId)
  return candidates[0]!
}
