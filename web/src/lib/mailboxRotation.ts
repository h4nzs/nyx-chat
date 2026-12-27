// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Recipient-side block rotation (docs/45 8F): blocking a peer rotates our
// receive handle in every direct and group chat that contains that peer.

import { createLogger } from './logger'

const logger = createLogger('lib/mailboxRotation')
async function blockedUserIds(): Promise<string[]> {
  const { useAuthStore } = await import('@store/auth')
  const blocked = (useAuthStore.getState() as { blockedUserIds?: unknown }).blockedUserIds
  return Array.isArray(blocked) ? blocked.filter((id): id is string => typeof id === 'string') : []
}

async function conversationsWith(userId: string): Promise<Array<{ id: string; isGroup: boolean }>> {
  const { useConversationStore } = await import('@store/conversation')
  const conversations = useConversationStore.getState().conversations as Array<{
    id: string
    isGroup?: boolean
    participants?: Array<Record<string, unknown>>
  }>
  return conversations
    .filter((conv) =>
      (conv.participants ?? []).some((participant) => {
        const id =
          participant.userId ??
          (participant.user as { id?: string } | undefined)?.id ??
          participant.id
        return id === userId
      })
    )
    .map((conv) => ({ id: conv.id, isGroup: conv.isGroup === true }))
}

export async function rotateOwnMailboxHandlesForBlockedUser(userId: string): Promise<string[]> {
  const conversations = await conversationsWith(userId)
  if (conversations.length === 0) return []
  const { rotateMyDirectMailboxToken } = await import('./directMailbox')
  const { rotateMyGroupMailboxToken } = await import('./groupMailboxRotation')
  const excluded = Array.from(new Set([...(await blockedUserIds()), userId]))
  const failed: string[] = []
  for (const conv of conversations) {
    try {
      if (conv.isGroup) await rotateMyGroupMailboxToken(conv.id, excluded)
      else await rotateMyDirectMailboxToken(conv.id)
    } catch (error) {
      logger.warn(`[Mailbox] Handle rotation failed for ${conv.id}:`, error)
      failed.push(conv.id)
    }
  }
  return failed
}

// Unblock rotates to a fresh handle (never back to the shared seed) and seals
// the new handle to the unblocked peer so they can reach us again.
export async function clearOwnMailboxHandlesForUnblockedUser(userId: string): Promise<void> {
  const conversations = await conversationsWith(userId)
  if (conversations.length === 0) return
  const { rotateMyDirectMailboxToken } = await import('./directMailbox')
  const { rotateMyGroupMailboxToken } = await import('./groupMailboxRotation')
  const excluded = (await blockedUserIds()).filter((id) => id !== userId)
  for (const conv of conversations) {
    try {
      if (conv.isGroup) await rotateMyGroupMailboxToken(conv.id, excluded)
      else await rotateMyDirectMailboxToken(conv.id, userId)
    } catch (error) {
      logger.warn(`[Mailbox] Handle rotation failed for ${conv.id}:`, error)
    }
  }
}
