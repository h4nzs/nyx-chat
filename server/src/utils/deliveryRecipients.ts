// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 §44.23] One delivery filter for block and message-request state.
 *
 * The send route used two filters with the same shape: `dropBlockedRecipients`
 * and `dropUndeliverableRequestRecipients`. Each sealed every target id again,
 * so a 500-member group paid 1000 tag computations per message for the same
 * answer. Here each target is sealed once and both lookups run together.
 *
 * A group (`checkPendingRequests: false`) never has request rows: creation
 * writes them only for a 1:1, so the second query is skipped entirely.
 *
 * The server compares sealed tags only, so it still cannot read who blocks whom.
 */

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
  /** True for a 1:1; a group has no message-request rows. */
  checkPendingRequests: boolean
}

/**
 * Return the targets that may receive this send: a target is dropped when
 * either side blocked the other, or (1:1 only) its request is not accepted.
 */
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
          // The target blocked the sender.
          { blockerTag: { in: targetTags }, blockedTag: { in: senderTags } },
          // The sender blocked the target (the client warns, the server must
          // not deliver either way).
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
