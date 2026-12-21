// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Gate SYSTEM writes on proof the server already holds: a membership row or the admin capability hash.

import { isAdminTokenValid } from './adminCapability.js'
import {
  filterConversationMembers,
  findMembership,
  type ConversationMembershipLookup,
  type MembershipLookup
} from './routingIdentity.js'

export const MAX_METADATA_TARGETS = 200

export interface GroupRealtimeAuthDb {
  conversation: {
    findUnique(args: {
      where: { id: string }
      select: {
        id?: boolean
        groupState?: boolean | { select: { adminSecretHash?: boolean; groupEpoch?: boolean } }
      }
    }): Promise<{
      id?: string
      groupState?: {
        adminSecretHash?: string | null
        groupEpoch?: number | null
      } | null
    } | null>
  }
  userHiddenConversation: MembershipLookup['userHiddenConversation'] &
    ConversationMembershipLookup['userHiddenConversation']
}

export type GroupSystemWriteDecision =
  | { ok: true; allowedTargets: string[]; isAdmin: boolean }
  | { ok: false; reason: 'not_found' | 'not_group' | 'unauthorized' }

export async function authorizeGroupSystemWrite(
  db: GroupRealtimeAuthDb,
  input: {
    userId: string
    conversationId: string
    adminCapabilityToken?: unknown
    targetRecipients?: unknown
    requireAdmin?: boolean
  }
): Promise<GroupSystemWriteDecision> {
  const conversation = await db.conversation.findUnique({
    where: { id: input.conversationId },
    select: { id: true, groupState: { select: { adminSecretHash: true, groupEpoch: true } } }
  })
  if (!conversation) return { ok: false, reason: 'not_found' }
  // Reject 1:1 conversations: they store no roster, so no other gate would apply.
  if (!conversation.groupState) return { ok: false, reason: 'not_group' }

  // A stale or expired member token is not a member.
  const isMember = await findMembership(
    db,
    { userId: input.userId, conversationId: input.conversationId },
    { requireFresh: true, groupEpoch: conversation.groupState.groupEpoch ?? 0 }
  )
  const token = typeof input.adminCapabilityToken === 'string' ? input.adminCapabilityToken : ''
  const isAdmin = isAdminTokenValid(conversation.groupState.adminSecretHash ?? null, token)

  if (input.requireAdmin && !isAdmin) return { ok: false, reason: 'unauthorized' }
  if (!isMember && !isAdmin) return { ok: false, reason: 'unauthorized' }

  const rawTargets = Array.isArray(input.targetRecipients)
    ? input.targetRecipients.slice(0, MAX_METADATA_TARGETS)
    : []
  const allowedTargets = await filterConversationMembers(db, input.conversationId, rawTargets)

  return { ok: true, allowedTargets, isAdmin }
}
