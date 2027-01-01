// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { StoryId, UserId } from '@nyx/shared'
import { asConversationId, asStoryId, asUserId } from '@nyx/shared'
import { isPlainObject, type SilentPayload } from '@utils/typeGuards'
import { decryptStoryPayload } from './storyCrypto'
import { saveStoryKey } from './shadowVaultDb'
import { resolvePseudonymToUserId } from './groupPseudonyms'
import {
  getStoryRecord,
  isStoryExpired,
  type StoryItem,
  type StoryReactionRecord,
  type StoryViewRecord
} from './storyStorage'
import { createLogger } from './logger'

const logger = createLogger('lib/storyInbox')

export const STORY_MAX_PAYLOAD_BYTES = 256 * 1024
export const STORY_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/
export const STORY_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
export const STORY_REACTION_EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🙏'] as const

const MAX_STORY_LIFETIME_MS = 25 * 60 * 60 * 1000
const CLOCK_SKEW_MS = 10 * 60 * 1000

type StoryPlaintext = NonNullable<StoryItem['decryptedData']>

export function extractStoryPayload(raw: unknown): StoryPlaintext | null {
  if (!isPlainObject(raw)) return null
  const text = typeof raw.text === 'string' ? raw.text : undefined
  const mediaUrl = typeof raw.mediaUrl === 'string' ? raw.mediaUrl : undefined
  const mimeType = typeof raw.mimeType === 'string' ? raw.mimeType : undefined
  const fileKey = typeof raw.fileKey === 'string' ? raw.fileKey : undefined
  if (text === undefined && mediaUrl === undefined) return null
  return { text, mediaUrl, mimeType, fileKey }
}

export function buildStoryKeyControl(story: StoryItem, key: string): string {
  return `STORY_KEY:${JSON.stringify({
    type: 'STORY_KEY',
    storyId: String(story.id),
    key,
    story: {
      id: String(story.id),
      senderId: String(story.senderId),
      encryptedPayload: story.encryptedPayload,
      createdAt: story.createdAt,
      expiresAt: story.expiresAt,
      allowsReplies: story.allowsReplies !== false,
      shareViewReceipts: story.shareViewReceipts !== false
    }
  })}`
}

export function buildStoryControlPayload(
  type: 'STORY_DELETE' | 'STORY_VIEW' | 'STORY_REACTION',
  storyId: string,
  extra: { emoji?: string } = {}
): string {
  return JSON.stringify({ type, storyId, ...extra })
}

export interface StoryKeyEnvelope {
  storyId: StoryId
  key: string
  senderId: UserId
  encryptedPayload: string
  createdAt: string
  expiresAt: string
  allowsReplies: boolean
  shareViewReceipts: boolean
}

export function parseStoryKeyControl(
  payload: SilentPayload,
  messageSenderId: string,
  now: number = Date.now()
): StoryKeyEnvelope | null {
  if (payload.type !== 'STORY_KEY') return null
  if (typeof payload.storyId !== 'string' || !STORY_ID_PATTERN.test(payload.storyId)) return null
  if (typeof payload.key !== 'string' || !STORY_KEY_PATTERN.test(payload.key)) return null
  const story = payload.story
  if (!story) return null
  if (story.id !== payload.storyId || story.senderId !== messageSenderId) return null
  if (
    typeof story.encryptedPayload !== 'string' ||
    story.encryptedPayload.length === 0 ||
    story.encryptedPayload.length > STORY_MAX_PAYLOAD_BYTES
  )
    return null
  const created = Date.parse(story.createdAt)
  const expires = Date.parse(story.expiresAt)
  if (!Number.isFinite(created) || !Number.isFinite(expires)) return null
  if (created > now + CLOCK_SKEW_MS) return null
  if (expires <= now) return null
  if (expires <= created || expires - created > MAX_STORY_LIFETIME_MS) return null
  return {
    storyId: asStoryId(story.id),
    key: payload.key,
    senderId: asUserId(messageSenderId),
    encryptedPayload: story.encryptedPayload,
    createdAt: story.createdAt,
    expiresAt: story.expiresAt,
    allowsReplies: story.allowsReplies !== false,
    shareViewReceipts: story.shareViewReceipts !== false
  }
}

async function upsertStoreStory(story: StoryItem): Promise<void> {
  const { useStoryStore } = await import('@store/story')
  await useStoryStore.getState().upsertStory(story)
}

async function currentUserId(): Promise<string | null> {
  const { useAuthStore } = await import('@store/auth')
  return useAuthStore.getState().user?.id ?? null
}

async function handleStoryKey(
  envelope: StoryKeyEnvelope,
  conversationId: string
): Promise<boolean> {
  const existing = await getStoryRecord(String(envelope.storyId))
  if (existing && existing.senderId !== envelope.senderId) return false

  let decrypted: unknown
  try {
    decrypted = await decryptStoryPayload(envelope.encryptedPayload, envelope.key)
  } catch (e) {
    logger.warn('Rejected story key envelope that cannot decrypt its payload', e)
    return false
  }
  const decryptedData = extractStoryPayload(decrypted)
  if (!decryptedData) return false

  const keyResult = await saveStoryKey(
    String(envelope.storyId),
    envelope.key,
    String(envelope.senderId)
  )
  if (keyResult !== 'saved') return false

  const record: StoryItem = {
    ...existing,
    id: envelope.storyId,
    senderId: envelope.senderId,
    encryptedPayload: envelope.encryptedPayload,
    createdAt: envelope.createdAt,
    expiresAt: envelope.expiresAt,
    conversationId: existing?.conversationId ?? asConversationId(conversationId),
    allowsReplies: envelope.allowsReplies,
    shareViewReceipts: envelope.shareViewReceipts,
    views: existing?.views ?? [],
    replies: existing?.replies ?? [],
    reactions: existing?.reactions ?? [],
    targets: existing?.targets ?? [],
    decryptedData
  }
  await upsertStoreStory(record)
  return true
}

async function handleStoryDelete(payload: SilentPayload, senderId: string): Promise<boolean> {
  const storyId = payload.storyId
  if (typeof storyId !== 'string' || !STORY_ID_PATTERN.test(storyId)) return false
  const existing = await getStoryRecord(storyId)
  if (!existing || existing.senderId !== senderId) return false
  const { useStoryStore } = await import('@store/story')
  await useStoryStore.getState().removeStory(storyId)
  return true
}

async function handleStoryView(
  payload: SilentPayload,
  senderId: string,
  createdAt: string
): Promise<boolean> {
  const storyId = payload.storyId
  if (typeof storyId !== 'string' || !STORY_ID_PATTERN.test(storyId)) return false
  const me = await currentUserId()
  if (!me || senderId === me) return false
  const existing = await getStoryRecord(storyId)
  if (!existing || existing.senderId !== me || isStoryExpired(existing)) return false
  const viewedAt = Date.parse(createdAt)
  const views: StoryViewRecord[] = existing.views ?? []
  if (views.some((v) => String(v.viewerId) === String(senderId))) return true
  const updated: StoryItem = {
    ...existing,
    views: [
      ...views,
      {
        viewerId: asUserId(senderId),
        viewedAt: Number.isFinite(viewedAt) ? viewedAt : Date.now()
      }
    ]
  }
  await upsertStoreStory(updated)
  return true
}

async function handleStoryReaction(
  payload: SilentPayload,
  senderId: string,
  createdAt: string
): Promise<boolean> {
  const storyId = payload.storyId
  if (typeof storyId !== 'string' || !STORY_ID_PATTERN.test(storyId)) return false
  if (typeof payload.emoji !== 'string') return false
  if (!(STORY_REACTION_EMOJIS as readonly string[]).includes(payload.emoji)) return false
  const me = await currentUserId()
  if (!me || senderId === me) return false
  const existing = await getStoryRecord(storyId)
  if (!existing || existing.senderId !== me || isStoryExpired(existing)) return false
  const reactionTime = Date.parse(createdAt)
  const reactions: StoryReactionRecord[] = (existing.reactions ?? []).filter(
    (r) => String(r.senderId) !== String(senderId)
  )
  reactions.push({
    senderId: asUserId(senderId),
    emoji: payload.emoji,
    createdAt: Number.isFinite(reactionTime)
      ? new Date(reactionTime).toISOString()
      : new Date().toISOString()
  })
  const updated: StoryItem = { ...existing, reactions }
  await upsertStoreStory(updated)
  return true
}

export async function handleStoryControlMessage(input: {
  conversationId: string
  senderId: string
  createdAt?: string
  payload: SilentPayload
}): Promise<boolean> {
  const { payload } = input
  // Group control messages carry the sender's pseudonym; story records use the real user id.
  const senderId = resolvePseudonymToUserId(input.conversationId, input.senderId) ?? input.senderId
  const createdAt = input.createdAt ?? new Date().toISOString()
  try {
    switch (payload.type) {
      case 'STORY_KEY': {
        const envelope = parseStoryKeyControl(payload, senderId)
        if (!envelope) return false
        return await handleStoryKey(envelope, input.conversationId)
      }
      case 'STORY_DELETE':
        return await handleStoryDelete(payload, senderId)
      case 'STORY_VIEW':
        return await handleStoryView(payload, senderId, createdAt)
      case 'STORY_REACTION':
        return await handleStoryReaction(payload, senderId, createdAt)
      default:
        return false
    }
  } catch (e) {
    logger.error('Failed to apply story control message', e)
    return false
  }
}
