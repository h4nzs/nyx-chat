// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { getParticipantUserId, type UserId } from '@nyx/shared'
import { useAuthStore } from '@store/auth'
import { useConversationStore } from '@store/conversation'
import { decryptStoryPayload } from './storyCrypto'
import { getStoryKey } from './shadowVaultDb'
import { extractStoryPayload } from './storyInbox'
import { getStoryRecord, isStoryExpired, type StoryItem } from './storyStorage'

export interface VerifiedStoryReply {
  storyId: string
  senderId: UserId
  text: string
  hasMedia: boolean
}

function isConversationAllowedForStory(
  story: StoryItem,
  conversationId: string,
  meId: string
): boolean {
  if (String(story.senderId) === String(meId)) {
    const targets = story.targets ?? []
    if (targets.length === 0) return false
    return targets.some((t) => String(t.conversationId) === String(conversationId))
  }
  const conv = useConversationStore
    .getState()
    .conversations.find((c) => String(c.id) === String(conversationId))
  if (conv) {
    if (conv.isGroup) {
      return !!story.conversationId && String(story.conversationId) === String(conversationId)
    }
    const peer = conv.participants.find((p) => getParticipantUserId(p) !== String(meId))
    if (!peer) return false
    if (String(getParticipantUserId(peer)) !== String(story.senderId)) return false
    return !story.conversationId || String(story.conversationId) === String(conversationId)
  }
  return !!story.conversationId && String(story.conversationId) === String(conversationId)
}

export async function resolveVerifiedStoryReply(input: {
  storyId?: string
  storyAuthorId?: string
  conversationId: string
}): Promise<VerifiedStoryReply | null> {
  if (!input.storyId || !input.storyAuthorId) return null
  const me = useAuthStore.getState().user
  if (!me) return null
  try {
    const story = await getStoryRecord(input.storyId)
    if (!story || isStoryExpired(story)) return null
    if (String(story.senderId) !== String(input.storyAuthorId)) return null
    if (story.allowsReplies === false) return null
    if (!isConversationAllowedForStory(story, input.conversationId, me.id)) return null
    const key = await getStoryKey(String(story.id))
    if (!key) return null
    let parsed: unknown
    try {
      parsed = await decryptStoryPayload(story.encryptedPayload, key)
    } catch {
      return null
    }
    const plaintext = extractStoryPayload(parsed)
    if (!plaintext) return null
    return {
      storyId: String(story.id),
      senderId: story.senderId,
      text: plaintext.text ?? '',
      hasMedia: !!plaintext.mediaUrl
    }
  } catch {
    return null
  }
}

export async function recordIncomingStoryReply(input: {
  storyId?: string
  messageId: string
  senderId: string
  text: string
  conversationId: string
  createdAt: string
}): Promise<void> {
  if (!input.storyId) return
  const me = useAuthStore.getState().user
  if (!me) return
  const story = await getStoryRecord(input.storyId)
  if (!story || isStoryExpired(story)) return
  if (String(story.senderId) !== String(me.id)) return
  if (story.allowsReplies === false) return
  if (!isConversationAllowedForStory(story, input.conversationId, me.id)) return
  const replies = story.replies ?? []
  if (replies.some((r) => r.id === input.messageId)) return
  const updated: StoryItem = {
    ...story,
    replies: [
      ...replies,
      {
        id: input.messageId,
        senderId: input.senderId as UserId,
        text: input.text,
        createdAt: input.createdAt
      }
    ]
  }
  const { useStoryStore } = await import('@store/story')
  await useStoryStore.getState().upsertStory(updated)
}
