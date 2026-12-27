// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Durable group metadata updates: online members still get the socket event,
// and every current member gets a small sealed META mailbox notice so an
// offline member refreshes the latest server metadata on the next pull.

import { getParticipantUserId, type SealedSenderKind } from '@nyx/shared'
import { chunkMailboxItemsForPost } from './mailbox'
import { createLogger } from './logger'

const logger = createLogger('lib/groupMetadataEvents')

const pendingSync = new Set<string>()

export interface GroupMetadataNoticeOptions {
  excludeUserIds?: Iterable<string>
}

function noticeTargets(
  participants: readonly unknown[],
  myId: string,
  excludeUserIds?: Iterable<string>
): string[] {
  const excluded = new Set(excludeUserIds ?? [])
  return Array.from(
    new Set(
      participants
        .map((participant) => getParticipantUserId(participant as never))
        .filter(
          (id): id is string =>
            typeof id === 'string' && id.length > 0 && id !== myId && !excluded.has(id)
        )
    )
  )
}

export async function sendGroupMetadataNotice(
  conversationId: string,
  options: GroupMetadataNoticeOptions = {}
): Promise<number> {
  const { useConversationStore } = await import('@store/conversation')
  const { useAuthStore } = await import('@store/auth')
  const myId = useAuthStore.getState().user?.id
  const conversation = useConversationStore
    .getState()
    .conversations.find((candidate) => candidate.id === conversationId)
  if (!myId || !conversation?.isGroup) return 0

  const targets = noticeTargets(conversation.participants ?? [], myId, options.excludeUserIds)
  if (targets.length === 0) return 0

  const { buildSealedItemForUser, postOpaqueMailbox } = await import('./mailboxDelivery')
  const content = JSON.stringify({ v: 1, metadata: true })
  const items: Array<{ recipientTag: string; kind: SealedSenderKind; payload: string }> = []
  for (const target of targets) {
    const item = await buildSealedItemForUser(conversationId, target, 'META', content).catch(
      (error) => {
        logger.warn('[Mailbox] Metadata notice seal failed for one member:', error)
        return undefined
      }
    )
    if (item) items.push(item)
  }
  if (items.length < targets.length) {
    throw new Error('MAILBOX_NOTICE_INCOMPLETE')
  }

  let posted = 0
  for (const chunk of chunkMailboxItemsForPost(items)) {
    const result = await postOpaqueMailbox(conversationId, chunk)
    const accepted = result.duplicate ? chunk.length : Number(result.written ?? 0)
    if (accepted < chunk.length) throw new Error('MAILBOX_PARTIAL_WRITE')
    posted += accepted
  }
  return posted
}

export async function syncGroupMetadataFromServer(conversationId: string): Promise<boolean> {
  const { fetchConversationMetadata } = await import('./conversationAuth')
  const { useConversationStore } = await import('@store/conversation')
  const serverConversation = await fetchConversationMetadata<{ encryptedMetadata?: string }>(
    conversationId
  )
  const encryptedMetadata = serverConversation?.encryptedMetadata
  if (!encryptedMetadata) return false
  await useConversationStore.getState().updateConversation(conversationId, { encryptedMetadata })
  return true
}

export async function requestGroupMetadataSync(conversationId: string): Promise<boolean> {
  pendingSync.add(conversationId)
  try {
    const synced = await syncGroupMetadataFromServer(conversationId)
    if (synced) pendingSync.delete(conversationId)
    return synced
  } catch (error) {
    logger.warn(`[Mailbox] Metadata refresh failed for ${conversationId}:`, error)
    return false
  }
}

export async function flushPendingGroupMetadataSync(): Promise<void> {
  for (const conversationId of pendingSync) {
    try {
      const synced = await syncGroupMetadataFromServer(conversationId)
      if (synced) pendingSync.delete(conversationId)
    } catch (error) {
      logger.warn(`[Mailbox] Pending metadata refresh failed for ${conversationId}:`, error)
    }
  }
}

export function resetGroupMetadataEventsForTests(): void {
  pendingSync.clear()
}
