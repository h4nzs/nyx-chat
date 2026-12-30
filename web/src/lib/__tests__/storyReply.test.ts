// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StoryItem } from '../storyStorage'

const state = vi.hoisted(() => ({
  records: new Map<string, StoryItem>(),
  keys: new Set<string>(['story_1', 'mine']),
  conversations: [] as Array<{
    id: string
    isGroup: boolean
    participants: Array<{ id: string; userId?: string }>
  }>,
  currentUser: { id: 'me' }
}))

vi.mock('../storyCrypto', () => ({
  decryptStoryPayload: async (payload: string) => JSON.parse(payload)
}))

vi.mock('../shadowVaultDb', () => ({
  getStoryKey: async (storyId: string) => (state.keys.has(storyId) ? 'k'.repeat(43) : null)
}))

vi.mock('../storyInbox', () => ({
  extractStoryPayload: (raw: unknown) => raw
}))

vi.mock('../storyStorage', async (importOriginal) => {
  const original = await importOriginal<typeof import('../storyStorage')>()
  return {
    ...original,
    getStoryRecord: async (storyId: string) => state.records.get(storyId),
    isStoryExpired: (story: StoryItem, now = Date.now()) => Date.parse(story.expiresAt) <= now
  }
})

vi.mock('@store/auth', () => ({
  useAuthStore: { getState: () => ({ user: state.currentUser }) }
}))

vi.mock('@store/conversation', () => ({
  useConversationStore: {
    getState: () => ({ conversations: state.conversations })
  }
}))

vi.mock('@store/story', () => ({
  useStoryStore: {
    getState: () => ({
      upsertStory: async (story: StoryItem) => {
        state.records.set(String(story.id), story)
      }
    })
  }
}))

const { recordIncomingStoryReply, resolveVerifiedStoryReply } = await import('../storyReply')

function receivedStory(overrides: Partial<StoryItem> = {}): StoryItem {
  return {
    id: 'story_1' as StoryItem['id'],
    senderId: 'alice' as StoryItem['senderId'],
    encryptedPayload: JSON.stringify({
      text: 'real story',
      mediaUrl: 'https://media/story',
      mimeType: 'image/png'
    }),
    createdAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    conversationId: 'conv_direct' as StoryItem['conversationId'],
    allowsReplies: true,
    ...overrides
  }
}

beforeEach(() => {
  state.records.clear()
  state.keys = new Set(['story_1', 'mine'])
  state.conversations = [
    { id: 'conv_direct', isGroup: false, participants: [{ id: 'me' }, { id: 'alice' }] },
    { id: 'conv_other', isGroup: false, participants: [{ id: 'me' }, { id: 'bob' }] },
    { id: 'conv_group', isGroup: true, participants: [{ id: 'me' }, { id: 'alice' }] }
  ]
  state.currentUser = { id: 'me' }
})

describe('resolveVerifiedStoryReply', () => {
  it('uses the local decrypted story and matches author and conversation', async () => {
    state.records.set('story_1', receivedStory())
    const verified = await resolveVerifiedStoryReply({
      storyId: 'story_1',
      storyAuthorId: 'alice',
      conversationId: 'conv_direct'
    })
    expect(verified).toEqual({
      storyId: 'story_1',
      senderId: 'alice',
      text: 'real story',
      hasMedia: true
    })
  })

  it('rejects a spoofed author, wrong direct peer, or unrelated conversation', async () => {
    state.records.set('story_1', receivedStory())
    expect(
      await resolveVerifiedStoryReply({
        storyId: 'story_1',
        storyAuthorId: 'mallory',
        conversationId: 'conv_direct'
      })
    ).toBeNull()
    expect(
      await resolveVerifiedStoryReply({
        storyId: 'story_1',
        storyAuthorId: 'alice',
        conversationId: 'conv_other'
      })
    ).toBeNull()
    expect(
      await resolveVerifiedStoryReply({
        storyId: 'story_1',
        storyAuthorId: 'alice',
        conversationId: 'conv_group'
      })
    ).toBeNull()
    state.records.set(
      'story_1',
      receivedStory({ conversationId: 'conv_group' as StoryItem['conversationId'] })
    )
    expect(
      await resolveVerifiedStoryReply({
        storyId: 'story_1',
        storyAuthorId: 'alice',
        conversationId: 'conv_group'
      })
    ).not.toBeNull()
  })

  it('rejects expired stories, disabled replies, missing keys, and unknown story ids', async () => {
    state.records.set('story_1', receivedStory({ allowsReplies: false }))
    expect(
      await resolveVerifiedStoryReply({
        storyId: 'story_1',
        storyAuthorId: 'alice',
        conversationId: 'conv_direct'
      })
    ).toBeNull()
    state.records.set(
      'story_1',
      receivedStory({ expiresAt: new Date(Date.now() - 1000).toISOString() })
    )
    expect(
      await resolveVerifiedStoryReply({
        storyId: 'story_1',
        storyAuthorId: 'alice',
        conversationId: 'conv_direct'
      })
    ).toBeNull()
    state.records.set('story_1', receivedStory())
    state.keys.delete('story_1')
    expect(
      await resolveVerifiedStoryReply({
        storyId: 'story_1',
        storyAuthorId: 'alice',
        conversationId: 'conv_direct'
      })
    ).toBeNull()
    expect(
      await resolveVerifiedStoryReply({
        storyId: 'missing',
        storyAuthorId: 'alice',
        conversationId: 'conv_direct'
      })
    ).toBeNull()
  })
})

describe('recordIncomingStoryReply', () => {
  it('records replies on own stories only for valid target conversations and dedupes', async () => {
    state.records.set('mine', {
      id: 'mine' as StoryItem['id'],
      senderId: 'me' as StoryItem['senderId'],
      encryptedPayload: JSON.stringify({ text: 'my story' }),
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      targets: [
        {
          key: 'user:alice',
          kind: 'user',
          id: 'alice',
          conversationId: 'conv_direct' as NonNullable<StoryItem['conversationId']>,
          status: 'sent'
        }
      ],
      replies: []
    })
    await recordIncomingStoryReply({
      storyId: 'mine',
      messageId: 'msg_1',
      senderId: 'alice',
      text: 'nice!',
      conversationId: 'conv_other',
      createdAt: new Date().toISOString()
    })
    expect(state.records.get('mine')?.replies).toHaveLength(0)

    await recordIncomingStoryReply({
      storyId: 'mine',
      messageId: 'msg_1',
      senderId: 'alice',
      text: 'nice!',
      conversationId: 'conv_direct',
      createdAt: new Date().toISOString()
    })
    await recordIncomingStoryReply({
      storyId: 'mine',
      messageId: 'msg_1',
      senderId: 'alice',
      text: 'nice!',
      conversationId: 'conv_direct',
      createdAt: new Date().toISOString()
    })
    expect(state.records.get('mine')?.replies).toEqual([
      expect.objectContaining({ id: 'msg_1', text: 'nice!', senderId: 'alice' })
    ])
  })
})
