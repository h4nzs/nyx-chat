// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SilentPayload } from '@utils/typeGuards'
import type { StoryItem } from '../storyStorage'

const KEY_A = 'a'.repeat(43)
const KEY_B = 'b'.repeat(43)

const state = vi.hoisted(() => ({
  records: new Map<string, StoryItem>(),
  keys: new Map<string, { key: string; senderId?: string }>(),
  currentUser: { id: 'me' },
  pseudonymMap: {} as Record<string, Record<string, string>>
}))

vi.mock('../groupPseudonyms', () => ({
  resolvePseudonymToUserId: (conversationId: string, pseudonym: string) =>
    state.pseudonymMap[conversationId]?.[pseudonym]
}))

vi.mock('../storyCrypto', () => ({
  decryptStoryPayload: async (payload: string) => JSON.parse(payload)
}))

vi.mock('../shadowVaultDb', () => ({
  getStoryKey: async (storyId: string) => state.keys.get(storyId)?.key ?? null,
  saveStoryKey: async (storyId: string, key: string, senderId?: string) => {
    const existing = state.keys.get(storyId)
    if (existing) {
      if (senderId && existing.senderId && existing.senderId !== senderId) return 'owner_mismatch'
      if (existing.key !== key) return 'key_mismatch'
      return 'saved'
    }
    state.keys.set(storyId, { key, senderId })
    return 'saved'
  }
}))

vi.mock('../storyStorage', async (importOriginal) => {
  const original = await importOriginal<typeof import('../storyStorage')>()
  return {
    ...original,
    getStoryRecord: async (storyId: string) => state.records.get(storyId),
    isStoryExpired: (story: StoryItem, now = Date.now()) => Date.parse(story.expiresAt) <= now
  }
})

vi.mock('@store/story', () => ({
  useStoryStore: {
    getState: () => ({
      upsertStory: async (story: StoryItem) => {
        state.records.set(String(story.id), story)
      },
      removeStory: async (storyId: string) => {
        state.records.delete(storyId)
      }
    })
  }
}))

vi.mock('@store/auth', () => ({
  useAuthStore: {
    getState: () => ({ user: state.currentUser })
  }
}))

const { handleStoryControlMessage, parseStoryKeyControl } = await import('../storyInbox')

function storyEnvelope(overrides: Record<string, unknown> = {}) {
  const now = Date.now()
  return {
    type: 'STORY_KEY' as const,
    storyId: 'story_1',
    key: KEY_A,
    story: {
      id: 'story_1',
      senderId: 'alice',
      encryptedPayload: JSON.stringify({ text: 'hello story' }),
      createdAt: new Date(now - 1000).toISOString(),
      expiresAt: new Date(now + 86_400_000).toISOString(),
      allowsReplies: true,
      ...overrides
    }
  } as unknown as SilentPayload
}

beforeEach(() => {
  state.records.clear()
  state.keys.clear()
  state.currentUser = { id: 'me' }
  state.pseudonymMap = {}
})

describe('parseStoryKeyControl', () => {
  it('accepts a signed envelope from the matching author', () => {
    const parsed = parseStoryKeyControl(storyEnvelope(), 'alice')
    expect(parsed?.storyId).toBe('story_1')
    expect(parsed?.senderId).toBe('alice')
    expect(parsed?.shareViewReceipts).toBe(true)
    expect(
      parseStoryKeyControl(storyEnvelope({ shareViewReceipts: false }), 'alice')?.shareViewReceipts
    ).toBe(false)
  })

  it('rejects a spoofed author, bad key, expired story, or oversized payload', () => {
    expect(parseStoryKeyControl(storyEnvelope(), 'mallory')).toBeNull()
    expect(parseStoryKeyControl(storyEnvelope({ id: 'other' }), 'alice')).toBeNull()
    const badKey = storyEnvelope()
    badKey.key = 'short'
    expect(parseStoryKeyControl(badKey, 'alice')).toBeNull()
    const expired = storyEnvelope({
      createdAt: new Date(Date.now() - 200_000_000).toISOString(),
      expiresAt: new Date(Date.now() - 1000).toISOString()
    })
    expect(parseStoryKeyControl(expired, 'alice')).toBeNull()
    expect(
      parseStoryKeyControl(storyEnvelope({ encryptedPayload: 'x'.repeat(256 * 1024 + 1) }), 'alice')
    ).toBeNull()
  })
})

describe('handleStoryControlMessage', () => {
  it('stores the story and key only when sender matches the envelope author', async () => {
    const spoofed = await handleStoryControlMessage({
      conversationId: 'conv_1',
      senderId: 'mallory',
      payload: storyEnvelope()
    })
    expect(spoofed).toBe(false)
    expect(state.records.size).toBe(0)
    expect(state.keys.size).toBe(0)

    const applied = await handleStoryControlMessage({
      conversationId: 'conv_1',
      senderId: 'alice',
      payload: storyEnvelope()
    })
    expect(applied).toBe(true)
    expect(state.records.get('story_1')?.decryptedData?.text).toBe('hello story')
    expect(state.keys.get('story_1')?.senderId).toBe('alice')
  })

  it('prevents another sender from overwriting a story or its key', async () => {
    expect(
      await handleStoryControlMessage({
        conversationId: 'conv_1',
        senderId: 'alice',
        payload: storyEnvelope()
      })
    ).toBe(true)
    const overrideAttempt = await handleStoryControlMessage({
      conversationId: 'conv_1',
      senderId: 'mallory',
      payload: storyEnvelope({ senderId: 'mallory' })
    })
    expect(overrideAttempt).toBe(false)
    expect(state.keys.get('story_1')?.key).toBe(KEY_A)

    const sameAuthorWrongKey = await handleStoryControlMessage({
      conversationId: 'conv_1',
      senderId: 'alice',
      payload: { ...storyEnvelope(), key: KEY_B }
    })
    expect(sameAuthorWrongKey).toBe(false)
    expect(state.keys.get('story_1')?.key).toBe(KEY_A)
  })

  it('rejects a payload that cannot be decrypted without saving the key', async () => {
    const broken = storyEnvelope({ encryptedPayload: 'not-json' })
    expect(
      await handleStoryControlMessage({
        conversationId: 'conv_1',
        senderId: 'alice',
        payload: broken
      })
    ).toBe(false)
    expect(state.keys.has('story_1')).toBe(false)
  })

  it('accepts delete only from the story author', async () => {
    await handleStoryControlMessage({
      conversationId: 'conv_1',
      senderId: 'alice',
      payload: storyEnvelope()
    })
    const wrong = await handleStoryControlMessage({
      conversationId: 'conv_1',
      senderId: 'mallory',
      payload: { type: 'STORY_DELETE', storyId: 'story_1' }
    })
    expect(wrong).toBe(false)
    expect(state.records.has('story_1')).toBe(true)

    const right = await handleStoryControlMessage({
      conversationId: 'conv_1',
      senderId: 'alice',
      payload: { type: 'STORY_DELETE', storyId: 'story_1' }
    })
    expect(right).toBe(true)
    expect(state.records.has('story_1')).toBe(false)
  })

  it('records unique views and allowed reactions on own stories only', async () => {
    state.records.set('mine', {
      id: 'mine' as StoryItem['id'],
      senderId: 'me' as StoryItem['senderId'],
      encryptedPayload: JSON.stringify({ text: 'mine' }),
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      views: [],
      reactions: []
    })
    const view = await handleStoryControlMessage({
      conversationId: 'conv_1',
      senderId: 'bob',
      createdAt: new Date().toISOString(),
      payload: { type: 'STORY_VIEW', storyId: 'mine' }
    })
    expect(view).toBe(true)
    await handleStoryControlMessage({
      conversationId: 'conv_1',
      senderId: 'bob',
      createdAt: new Date().toISOString(),
      payload: { type: 'STORY_VIEW', storyId: 'mine' }
    })
    expect(state.records.get('mine')?.views).toHaveLength(1)

    const badEmoji = await handleStoryControlMessage({
      conversationId: 'conv_1',
      senderId: 'bob',
      payload: { type: 'STORY_REACTION', storyId: 'mine', emoji: 'not-an-emoji' }
    })
    expect(badEmoji).toBe(false)
    const reaction = await handleStoryControlMessage({
      conversationId: 'conv_1',
      senderId: 'bob',
      payload: { type: 'STORY_REACTION', storyId: 'mine', emoji: '👍' }
    })
    expect(reaction).toBe(true)
    expect(state.records.get('mine')?.reactions).toEqual([
      expect.objectContaining({ emoji: '👍', senderId: 'bob' })
    ])
    const selfView = await handleStoryControlMessage({
      conversationId: 'conv_1',
      senderId: 'me',
      payload: { type: 'STORY_VIEW', storyId: 'mine' }
    })
    expect(selfView).toBe(false)
  })

  it('resolves a group pseudonym to the real user id for keys, views, reactions, and deletes', async () => {
    state.pseudonymMap.conv_group = { P_ALICE: 'alice', P_BOB: 'bob' }
    expect(
      await handleStoryControlMessage({
        conversationId: 'conv_group',
        senderId: 'P_ALICE',
        payload: storyEnvelope()
      })
    ).toBe(true)
    expect(state.records.get('story_1')?.senderId).toBe('alice')
    expect(state.keys.get('story_1')?.senderId).toBe('alice')

    state.records.set('mine', {
      id: 'mine' as StoryItem['id'],
      senderId: 'me' as StoryItem['senderId'],
      encryptedPayload: JSON.stringify({ text: 'mine' }),
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      views: [],
      reactions: []
    })
    expect(
      await handleStoryControlMessage({
        conversationId: 'conv_group',
        senderId: 'P_BOB',
        createdAt: new Date().toISOString(),
        payload: { type: 'STORY_VIEW', storyId: 'mine' }
      })
    ).toBe(true)
    expect(state.records.get('mine')?.views?.[0]?.viewerId).toBe('bob')
    expect(
      await handleStoryControlMessage({
        conversationId: 'conv_group',
        senderId: 'P_BOB',
        payload: { type: 'STORY_REACTION', storyId: 'mine', emoji: '👍' }
      })
    ).toBe(true)
    expect(state.records.get('mine')?.reactions?.[0]?.senderId).toBe('bob')
    expect(
      await handleStoryControlMessage({
        conversationId: 'conv_group',
        senderId: 'P_ALICE',
        payload: { type: 'STORY_DELETE', storyId: 'story_1' }
      })
    ).toBe(true)
    expect(state.records.has('story_1')).toBe(false)
  })
})
