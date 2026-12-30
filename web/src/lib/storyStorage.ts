// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { ConversationId, Story, StoryId, UserId } from '@nyx/shared'
import { asConversationId, asUserId } from '@nyx/shared'
import { deleteAppRow, getAppRow, listAppRows, putAppRow } from './storage/appStorage'
import { decryptVaultText, encryptVaultText } from './shadowVaultDb'

export type StoryAudience = 'ALL' | 'EXCLUDE' | 'ONLY'

export type StorySendStatus = 'sending' | 'sent' | 'failed'

export interface StorySendTarget {
  key: string
  kind: 'user' | 'group'
  id: string
  conversationId: ConversationId
  status: StorySendStatus
}

export interface StoryViewRecord {
  viewerId: UserId
  viewedAt: number
}

export interface StoryReplyRecord {
  id: string
  senderId: UserId
  text: string
  createdAt: string
}

export interface StoryReactionRecord {
  senderId: UserId
  emoji: string
  createdAt: string
}

export interface StoryItem extends Story {
  conversationId?: ConversationId
  allowsReplies?: boolean
  shareViewReceipts?: boolean
  targets?: StorySendTarget[]
  views?: StoryViewRecord[]
  replies?: StoryReplyRecord[]
  reactions?: StoryReactionRecord[]
  readAt?: number | null
}

export interface StoryPrivacyPrefs {
  privacy: StoryAudience
  selectedUserIds: string[]
  allowsReplies: boolean
  shareViewReceipts: boolean
}

export interface StoryDistributionList {
  id: string
  name: string
  memberIds: string[]
  allowsReplies: boolean
  createdAt: number
}

interface SealedRow {
  id: string
  data: string
}

const DEFAULT_PREFS: StoryPrivacyPrefs = {
  privacy: 'ALL',
  selectedUserIds: [],
  allowsReplies: true,
  shareViewReceipts: true
}

async function putSealed(
  table: 'stories' | 'storyReads' | 'storyLists' | 'storyPrefs',
  id: string,
  value: unknown
): Promise<void> {
  const sealed = await encryptVaultText(JSON.stringify(value))
  await putAppRow<SealedRow>(table, id, { id, data: sealed })
}

async function getSealed<T>(
  table: 'stories' | 'storyReads' | 'storyLists' | 'storyPrefs',
  id: string
): Promise<T | undefined> {
  const row = await getAppRow<SealedRow>(table, id)
  if (!row?.data) return undefined
  const plain = await decryptVaultText(row.data)
  if (!plain) return undefined
  try {
    return JSON.parse(plain) as T
  } catch {
    return undefined
  }
}

async function listSealed<T>(
  table: 'stories' | 'storyReads' | 'storyLists' | 'storyPrefs'
): Promise<T[]> {
  const rows = await listAppRows<SealedRow>(table)
  const items: T[] = []
  for (const row of rows) {
    if (!row?.data) continue
    const plain = await decryptVaultText(row.data)
    if (!plain) continue
    try {
      items.push(JSON.parse(plain) as T)
    } catch {
      // Ignore corrupt rows; a later sweep removes them.
    }
  }
  return items
}

export async function saveStoryRecord(story: StoryItem): Promise<void> {
  const normalized: StoryItem = {
    ...story,
    id: String(story.id) as StoryId,
    senderId: asUserId(String(story.senderId)),
    conversationId: story.conversationId
      ? asConversationId(String(story.conversationId))
      : undefined,
    views: story.views ?? [],
    replies: story.replies ?? [],
    reactions: story.reactions ?? [],
    targets: story.targets ?? []
  }
  await putSealed('stories', String(normalized.id), normalized)
}

export async function getStoryRecord(storyId: string): Promise<StoryItem | undefined> {
  return getSealed<StoryItem>('stories', storyId)
}

export async function listStoryRecords(): Promise<StoryItem[]> {
  return listSealed<StoryItem>('stories')
}

export async function deleteStoryRecord(storyId: string): Promise<void> {
  await deleteAppRow('stories', storyId)
}

export async function saveStoryRead(storyId: string, readAt: number = Date.now()): Promise<void> {
  await putSealed('storyReads', storyId, { id: storyId, readAt })
}

export async function listStoryReads(): Promise<Record<string, number>> {
  const rows = await listSealed<{ id: string; readAt: number }>('storyReads')
  const reads: Record<string, number> = {}
  for (const row of rows) {
    if (typeof row.id === 'string' && typeof row.readAt === 'number') reads[row.id] = row.readAt
  }
  return reads
}

export async function deleteStoryRead(storyId: string): Promise<void> {
  await deleteAppRow('storyReads', storyId)
}

export async function getStoryPrefs(): Promise<StoryPrivacyPrefs> {
  const prefs = await getSealed<Partial<StoryPrivacyPrefs>>('storyPrefs', 'myStory')
  if (!prefs) return { ...DEFAULT_PREFS }
  return {
    privacy:
      prefs.privacy === 'EXCLUDE' || prefs.privacy === 'ONLY' || prefs.privacy === 'ALL'
        ? prefs.privacy
        : 'ALL',
    selectedUserIds: Array.isArray(prefs.selectedUserIds)
      ? prefs.selectedUserIds.filter((id): id is string => typeof id === 'string')
      : [],
    allowsReplies: prefs.allowsReplies !== false,
    shareViewReceipts: prefs.shareViewReceipts !== false
  }
}

export async function saveStoryPrefs(prefs: StoryPrivacyPrefs): Promise<void> {
  await putSealed('storyPrefs', 'myStory', {
    id: 'myStory',
    ...prefs,
    selectedUserIds: Array.from(new Set(prefs.selectedUserIds))
  })
}

export async function listStoryLists(): Promise<StoryDistributionList[]> {
  const rows = await listSealed<StoryDistributionList>('storyLists')
  return rows
    .filter(
      (row) =>
        row &&
        typeof row.id === 'string' &&
        typeof row.name === 'string' &&
        Array.isArray(row.memberIds)
    )
    .map((row) => ({
      ...row,
      memberIds: row.memberIds.filter((id) => typeof id === 'string'),
      allowsReplies: row.allowsReplies !== false
    }))
}

export async function saveStoryList(list: StoryDistributionList): Promise<void> {
  await putSealed('storyLists', list.id, list)
}

export async function deleteStoryList(id: string): Promise<void> {
  await deleteAppRow('storyLists', id)
}

export function isStoryExpired(
  story: Pick<StoryItem, 'expiresAt'>,
  now: number = Date.now()
): boolean {
  const expiry = Date.parse(story.expiresAt)
  return !Number.isFinite(expiry) || expiry <= now
}
