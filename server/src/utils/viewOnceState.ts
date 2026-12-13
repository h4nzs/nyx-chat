// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// View-once state lives in Redis keyed by conversation-scoped tags; losing it degrades, never deletes unopened messages.

import { MAX_MESSAGE_TTL_SECONDS } from '@nyx/shared';
import { conversationScopedTag } from './atRestSecrets.js';
import {
  filterConversationParticipants,
  type ConversationParticipantDb,
} from './conversationParticipants.js';

export const VIEW_ONCE_GRACE_SECONDS = 60 * 60

export const MAX_VIEW_ONCE_TTL_SECONDS = MAX_MESSAGE_TTL_SECONDS + VIEW_ONCE_GRACE_SECONDS

export interface ViewOnceMulti {
  sAdd(key: string, members: string[]): ViewOnceMulti
  sIsMember(key: string, member: string): ViewOnceMulti
  sCard(key: string): ViewOnceMulti
  expire(key: string, seconds: number): ViewOnceMulti
  exec(): Promise<unknown>
}

export interface ViewOnceRedisClient {
  sAdd(key: string, members: string[]): Promise<number | boolean>
  sIsMember(key: string, member: string): Promise<number | boolean>
  sCard(key: string): Promise<number | boolean>
  exists(key: string): Promise<number | boolean>
  expire(key: string, seconds: number): Promise<number | boolean>
  ttl(key: string): Promise<number | boolean>
  multi(): ViewOnceMulti
}

function replies(result: unknown): readonly unknown[] {
  return Array.isArray(result) ? result : []
}

export function viewOnceRecipientsKey(messageId: string): string {
  return `viewonce:${messageId}:recipients`
}

export function viewOnceOpenedKey(messageId: string): string {
  return `viewonce:${messageId}:opened`
}

export function viewOnceTtlSeconds(expiresAt?: Date | null): number {
  const remaining = expiresAt ? Math.ceil((expiresAt.getTime() - Date.now()) / 1000) : 0
  if (!Number.isFinite(remaining) || remaining <= 0) return MAX_VIEW_ONCE_TTL_SECONDS
  return Math.min(remaining + VIEW_ONCE_GRACE_SECONDS, MAX_VIEW_ONCE_TTL_SECONDS)
}

export async function recordViewOnceRecipients(
  redis: ViewOnceRedisClient,
  db: ConversationParticipantDb,
  opts: {
    conversationId: string
    messageId: string
    senderId?: string
    senderTag?: string
    recipients: readonly unknown[]
    expiresAt?: Date | null
  }
): Promise<number> {
  const { conversationId, messageId, senderId, senderTag, recipients, expiresAt } = opts
  if (!conversationId || !messageId || recipients.length === 0) return 0

  const verified = await filterConversationParticipants(
    db,
    conversationId,
    senderId ? recipients.filter((id) => id !== senderId) : recipients.slice()
  )
  if (verified.length === 0) return 0

  const tags = Array.from(new Set(verified))
    .map((userId) => conversationScopedTag(conversationId, userId))
    .filter((tag) => tag !== senderTag)
  if (tags.length === 0) return 0
  const key = viewOnceRecipientsKey(messageId)
  await redis.multi().sAdd(key, tags).expire(key, viewOnceTtlSeconds(expiresAt)).exec()
  return tags.length
}

export async function isAddressedViewOnceRecipient(
  redis: ViewOnceRedisClient,
  opts: { messageId: string; conversationId: string; userId?: string; readerTag?: string }
): Promise<boolean | null> {
  const { messageId, conversationId, userId, readerTag } = opts
  if (!messageId || !conversationId || (!userId && !readerTag)) return null

  const key = viewOnceRecipientsKey(messageId)
  if (Number(await redis.exists(key)) === 0) return null
  const tag = readerTag ?? conversationScopedTag(conversationId, userId!)
  return Number(await redis.sIsMember(key, tag)) > 0
}

export async function markViewOnceOpened(
  redis: ViewOnceRedisClient,
  opts: {
    messageId: string
    conversationId: string
    userId?: string
    readerTag?: string
    expiresAt?: Date | null
  }
): Promise<{ recipients: number; opened: number; allOpened: boolean }> {
  const { messageId, conversationId, userId, readerTag, expiresAt } = opts
  const tag = readerTag ?? conversationScopedTag(conversationId, userId!)
  const openedKey = viewOnceOpenedKey(messageId)
  const recipientsKey = viewOnceRecipientsKey(messageId)
  if (!userId && !readerTag) return { recipients: 0, opened: 0, allOpened: false }

  const recipientsTtl = Number(await redis.ttl(recipientsKey))
  const ttl = recipientsTtl > 0
    ? Math.min(recipientsTtl, MAX_VIEW_ONCE_TTL_SECONDS)
    : viewOnceTtlSeconds(expiresAt)
  const result = await redis
    .multi()
    .sAdd(openedKey, [tag])
    .expire(openedKey, ttl)
    .sCard(recipientsKey)
    .sCard(openedKey)
    .exec()
  const counts = replies(result)
  const recipients = Number(counts[2] ?? 0)
  const opened = Number(counts[3] ?? 0)
  // No recipient set means never assume everyone opened.
  return { recipients, opened, allOpened: recipients > 0 && opened >= recipients }
}

export async function openedViewOnceIds(
  redis: ViewOnceRedisClient,
  opts: { conversationId: string; userId?: string; readerTag?: string; messageIds: readonly string[] }
): Promise<Set<string>> {
  const { conversationId, userId, readerTag, messageIds } = opts
  const opened = new Set<string>()
  if (messageIds.length === 0) return opened
  if (!userId && !readerTag) return opened

  const tag = readerTag ?? conversationScopedTag(conversationId, userId!)
  const multi = redis.multi()
  for (const messageId of messageIds) multi.sIsMember(viewOnceOpenedKey(messageId), tag)
  const results = replies(await multi.exec())
  messageIds.forEach((messageId, index) => {
    if (Number(results[index]) === 1) opened.add(messageId)
  })
  return opened
}
