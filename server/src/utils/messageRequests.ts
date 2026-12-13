// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// A conversation without a request row is not gated; groups never get one.

import type { MessageRequestStatus } from '@prisma/client'
import { routingCandidates } from './routingIdentity.js'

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

// Accept raises verifiedByTarget; decline must not prove the row.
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
