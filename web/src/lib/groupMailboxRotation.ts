// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Group block rotation (docs/45 8F): rotate my mailbox handle and hand the new
// handle to every other member through their sealed mailbox, so offline members
// still learn it when they next pull. The blocked peer is not notified.

import { getParticipantUserId } from '@nyx/shared'
import { bytesToBase64Url } from './base64url'
import { chunkMailboxItemsForPost } from './mailbox'
import { createLogger } from './logger'

const logger = createLogger('lib/groupMailboxRotation')

export function selectGroupRotationTargets(
  participantIds: readonly string[],
  myId: string,
  excludeUserIds?: string | readonly string[]
): string[] {
  const excluded = new Set(
    Array.isArray(excludeUserIds) ? excludeUserIds : excludeUserIds ? [excludeUserIds] : []
  )
  return Array.from(new Set(participantIds)).filter(
    (id) => id.length > 0 && id !== myId && !excluded.has(id)
  )
}

function newMailboxToken(): string {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)))
}

interface MailboxHandlePostError extends Error {
  deliveredTargets?: string[]
}

interface MailboxHandleEntry {
  userId: string
  item: { recipientTag: string; kind: 'COVER'; payload: string }
}

async function buildCoverEntries(
  conversationId: string,
  targetUserIds: readonly string[],
  content: string
): Promise<MailboxHandleEntry[]> {
  if (targetUserIds.length === 0) return []
  const { buildSealedItemForUser } = await import('./mailboxDelivery')
  const entries: MailboxHandleEntry[] = []
  for (const userId of targetUserIds) {
    const item = await buildSealedItemForUser(conversationId, userId, 'COVER', content).catch(
      () => undefined
    )
    if (!item) throw new Error('MAILBOX_HANDLE_TARGET_UNAVAILABLE')
    entries.push({ userId, item: { ...item, kind: 'COVER' } })
  }
  return entries
}

async function buildMailboxHandleEntries(
  conversationId: string,
  targetUserIds: readonly string[],
  token: string | null
): Promise<MailboxHandleEntry[]> {
  return buildCoverEntries(
    conversationId,
    targetUserIds,
    JSON.stringify({ v: 1, mailboxHandle: { token } })
  )
}

async function postMailboxHandleEntries(
  conversationId: string,
  entries: readonly MailboxHandleEntry[]
): Promise<string[]> {
  if (entries.length === 0) return []
  const { postOpaqueMailbox } = await import('./mailboxDelivery')
  const deliveredTargets: string[] = []
  let attemptedTargets: string[] = []
  let offset = 0
  try {
    for (const itemChunk of chunkMailboxItemsForPost(entries.map((entry) => entry.item))) {
      const chunk = entries.slice(offset, offset + itemChunk.length)
      offset += chunk.length
      attemptedTargets = chunk.map((entry) => entry.userId)
      const result = await postOpaqueMailbox(conversationId, itemChunk)
      const accepted = result.duplicate ? chunk.length : Number(result.written ?? 0)
      if (accepted < chunk.length) throw new Error('MAILBOX_PARTIAL_WRITE')
      deliveredTargets.push(...attemptedTargets)
      attemptedTargets = []
    }
    return deliveredTargets
  } catch (error) {
    const postError = error instanceof Error ? error : new Error(String(error))
    ;(postError as MailboxHandlePostError).deliveredTargets = [
      ...new Set([...deliveredTargets, ...attemptedTargets])
    ]
    throw postError
  }
}

async function postMailboxHandleControl(
  conversationId: string,
  targetUserIds: readonly string[],
  token: string | null
): Promise<string[]> {
  const entries = await buildMailboxHandleEntries(conversationId, targetUserIds, token)
  return postMailboxHandleEntries(conversationId, entries)
}

async function updateMailboxGrantHash(
  conversationId: string,
  membershipToken: string,
  mailboxToken: string | null
): Promise<void> {
  const { authFetch } = await import('./api')
  const { deriveMailboxTagSeed } = await import('./mailbox')
  const { getOrCreateMailboxGrantToken } = await import('./mailboxGrantSecret')
  const grantToken = await getOrCreateMailboxGrantToken(conversationId)
  const mailboxTagToken = await deriveMailboxTagSeed(mailboxToken ?? membershipToken)
  await authFetch(`/api/conversations/${conversationId}/membership-token`, {
    method: 'POST',
    body: JSON.stringify({ token: membershipToken, mailboxGrantToken: grantToken, mailboxTagToken })
  })
}

const requestedHandleRosters = new Map<string, string>()

export function resetGroupMailboxRotationForTests(): void {
  requestedHandleRosters.clear()
}

async function blockedUserIds(): Promise<string[]> {
  const { useAuthStore } = await import('@store/auth')
  const blocked = (useAuthStore.getState() as { blockedUserIds?: unknown }).blockedUserIds
  return Array.isArray(blocked) ? blocked.filter((id): id is string => typeof id === 'string') : []
}

async function groupContext(conversationId: string) {
  const { useAuthStore } = await import('@store/auth')
  const { useConversationStore } = await import('@store/conversation')
  const { getMyDeliveryToken, getGroupMailboxTokenOverride, setGroupMailboxTokenOverride } =
    await import('@lib/groupPseudonyms')
  const myId = useAuthStore.getState().user?.id
  if (!myId) return undefined
  const conv = useConversationStore.getState().conversations.find((c) => c.id === conversationId)
  if (!conv?.isGroup) return undefined
  const metadata = conv.decryptedMetadata as { v?: number } | undefined
  if (!metadata || (metadata.v !== 2 && metadata.v !== 3)) return undefined
  const membershipToken = getMyDeliveryToken(conversationId)
  if (!membershipToken) return undefined
  const participantIds = (conv.participants ?? [])
    .map((participant) => getParticipantUserId(participant as never))
    .filter((id): id is string => typeof id === 'string')
  return {
    myId,
    membershipToken,
    participantIds,
    getGroupMailboxTokenOverride,
    setGroupMailboxTokenOverride
  }
}

export async function rotateMyGroupMailboxToken(
  conversationId: string,
  excludeUserIds?: string | readonly string[]
): Promise<string | undefined> {
  const ctx = await groupContext(conversationId)
  if (!ctx) return undefined
  const token = newMailboxToken()
  const previousToken = ctx.getGroupMailboxTokenOverride(conversationId, ctx.myId)
  const targets = selectGroupRotationTargets(ctx.participantIds, ctx.myId, excludeUserIds)
  const entries = await buildMailboxHandleEntries(conversationId, targets, token)
  try {
    await updateMailboxGrantHash(conversationId, ctx.membershipToken, token)
    await ctx.setGroupMailboxTokenOverride(conversationId, ctx.myId, token)
    await postMailboxHandleEntries(conversationId, entries)
  } catch (error) {
    const deliveredTargets = (error as MailboxHandlePostError).deliveredTargets ?? []
    await ctx.setGroupMailboxTokenOverride(conversationId, ctx.myId, previousToken ?? null)
    await updateMailboxGrantHash(conversationId, ctx.membershipToken, previousToken ?? null).catch(
      () => {}
    )
    if (deliveredTargets.length > 0) {
      await postMailboxHandleControl(conversationId, deliveredTargets, previousToken ?? null).catch(
        (rollbackError) => logger.warn('[Mailbox] Handle rollback notice failed:', rollbackError)
      )
    }
    throw error
  }
  return token
}

// A member added after another member rotated still reads the old metadata token;
// send my rotated handle again so the new member reaches my current mailbox.
export async function sendOwnMailboxHandleToAddedMembers(
  conversationId: string,
  addedUserIds: readonly string[]
): Promise<number> {
  const ctx = await groupContext(conversationId)
  if (!ctx) return 0
  const myToken = ctx.getGroupMailboxTokenOverride(conversationId, ctx.myId)
  if (!myToken) return 0
  const targets = Array.from(new Set(addedUserIds)).filter(
    (id) => id.length > 0 && id !== ctx.myId && ctx.participantIds.includes(id)
  )
  if (targets.length === 0) return 0
  const delivered = await postMailboxHandleControl(conversationId, targets, myToken)
  return delivered.length
}

// Ask every other member for its current handle through the sealed mailbox. An
// offline member replies when it next pulls, so a late join never relies on a
// realtime event that an offline member missed.
export async function requestGroupMailboxHandles(conversationId: string): Promise<number> {
  const ctx = await groupContext(conversationId)
  if (!ctx) return 0
  const targets = selectGroupRotationTargets(ctx.participantIds, ctx.myId, await blockedUserIds())
  if (targets.length === 0) return 0
  const entries = await buildCoverEntries(
    conversationId,
    targets,
    JSON.stringify({ v: 1, requestHandles: true })
  )
  const delivered = await postMailboxHandleEntries(conversationId, entries)
  return delivered.length
}

export async function requestGroupMailboxHandlesIfNeeded(conversationId: string): Promise<number> {
  const ctx = await groupContext(conversationId)
  if (!ctx) return 0
  const roster = [...ctx.participantIds].sort().join(',')
  if (requestedHandleRosters.get(conversationId) === roster) return 0
  try {
    const delivered = await requestGroupMailboxHandles(conversationId)
    requestedHandleRosters.set(conversationId, roster)
    return delivered
  } catch (error) {
    logger.warn('[Mailbox] Handle request failed:', error)
    return 0
  }
}

export async function sendOwnMailboxHandleToMember(
  conversationId: string,
  targetUserId: string
): Promise<boolean> {
  const ctx = await groupContext(conversationId)
  if (!ctx || !targetUserId || targetUserId === ctx.myId) return false
  if (!ctx.participantIds.includes(targetUserId)) return false
  const myToken = ctx.getGroupMailboxTokenOverride(conversationId, ctx.myId)
  if (!myToken) return false
  const entries = await buildMailboxHandleEntries(conversationId, [targetUserId], myToken)
  const delivered = await postMailboxHandleEntries(conversationId, entries)
  return delivered.length === 1
}
