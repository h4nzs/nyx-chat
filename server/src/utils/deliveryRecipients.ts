// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// One sealed tag per target serves both the block and the message-request lookup.

import { blockedUserTag, tagCandidates } from './routingIdentity.js'

export interface DeliveryFilterDb {
  blockedUser: {
    findMany(args: {
      where: Record<string, unknown>
      select: { blockerTag: true; blockedTag: true }
    }): Promise<Array<{ blockerTag: string; blockedTag: string }>>
  }
  messageRequest: {
    findMany(args: {
      where: {
        conversationId: string
        status: { in: ['PENDING', 'DECLINED'] }
        userId: { in: string[] }
      }
      select: { userId: true }
    }): Promise<Array<{ userId: string }>>
  }
}

export interface DeliveryFilterInput {
  conversationId: string
  senderUserId: string
  targetUserIds: readonly string[]
  checkPendingRequests: boolean
}

// A target is dropped when either side blocked the other, or its 1:1 request is not accepted.
export async function filterDeliveryRecipients(
  db: DeliveryFilterDb,
  input: DeliveryFilterInput
): Promise<string[]> {
  const candidates = Array.from(new Set(
    input.targetUserIds.filter((id) =>
      typeof id === 'string' && id.length > 0 && id !== input.senderUserId
    )
  ))
  if (candidates.length === 0) return []

  const senderTags = await tagCandidates(input.senderUserId)
  const sealedToUser = new Map<string, string>()
  await Promise.all(candidates.map(async (id) => {
    sealedToUser.set(await blockedUserTag(id), id)
  }))
  const targetTags = [...sealedToUser.keys()]

  const [blockRows, heldRows] = await Promise.all([
    db.blockedUser.findMany({
      where: {
        OR: [
          { blockerTag: { in: targetTags }, blockedTag: { in: senderTags } },
          { blockerTag: { in: senderTags }, blockedTag: { in: targetTags } },
        ],
      },
      select: { blockerTag: true, blockedTag: true },
    }),
    input.checkPendingRequests
      ? db.messageRequest.findMany({
          where: {
            conversationId: input.conversationId,
            status: { in: ['PENDING', 'DECLINED'] },
            userId: { in: targetTags },
          },
          select: { userId: true },
        })
      : Promise.resolve([]),
  ])

  const dropped = new Set<string>()
  for (const row of blockRows) {
    const target = sealedToUser.get(row.blockerTag) ?? sealedToUser.get(row.blockedTag)
    if (target) dropped.add(target)
  }
  for (const row of heldRows) {
    const target = sealedToUser.get(row.userId)
    if (target) dropped.add(target)
  }
  return candidates.filter((id) => !dropped.has(id))
}
