// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Group block rotation (docs/45 8F): rotate my mailbox handle and hand the new
// handle to every other member through their sealed mailbox, so offline members
// still learn it when they next pull. The blocked peer is not notified.

import { getParticipantUserId } from '@nyx/shared'
import { bytesToBase64Url } from './base64url'
import { chunkMailboxItemsForPost } from './mailbox'

export function selectGroupRotationTargets(
  participantIds: readonly string[],
  myId: string,
  excludeUserId?: string
): string[] {
  return Array.from(new Set(participantIds)).filter(
    (id) => id.length > 0 && id !== myId && id !== excludeUserId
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

async function buildMailboxHandleEntries(
  conversationId: string,
  targetUserIds: readonly string[],
  token: string | null
): Promise<MailboxHandleEntry[]> {
  if (targetUserIds.length === 0) return []
  const { buildSealedItemForUser } = await import('./mailboxDelivery')
  const content = JSON.stringify({ v: 1, mailboxHandle: { token } })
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

async function postMailboxHandleEntries(
  conversationId: string,
  entries: readonly MailboxHandleEntry[]
): Promise<string[]> {
  if (entries.length === 0) return []
  const { postOpaqueMailbox } = await import('./mailboxDelivery')
  const deliveredTargets: string[] = []
  let offset = 0
  try {
    for (const itemChunk of chunkMailboxItemsForPost(entries.map((entry) => entry.item))) {
      const chunk = entries.slice(offset, offset + itemChunk.length)
      offset += chunk.length
      const result = await postOpaqueMailbox(conversationId, itemChunk)
      const accepted = result.duplicate ? chunk.length : Number(result.written ?? 0)
      if (accepted < chunk.length) throw new Error('MAILBOX_PARTIAL_WRITE')
      deliveredTargets.push(...chunk.map((entry) => entry.userId))
    }
    return deliveredTargets
  } catch (error) {
    const postError = error instanceof Error ? error : new Error(String(error))
    ;(postError as MailboxHandlePostError).deliveredTargets = deliveredTargets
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
  if (!mailboxToken) {
    await authFetch(`/api/conversations/${conversationId}/membership-token`, {
      method: 'POST',
      body: JSON.stringify({ token: membershipToken })
    })
    return
  }
  const { deriveMailboxGrantToken } = await import('./mailbox')
  const grantToken = await deriveMailboxGrantToken(mailboxToken)
  await authFetch(`/api/conversations/${conversationId}/membership-token`, {
    method: 'POST',
    body: JSON.stringify({ token: membershipToken, mailboxGrantToken: grantToken })
  })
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
  excludeUserId?: string
): Promise<string | undefined> {
  const ctx = await groupContext(conversationId)
  if (!ctx) return undefined
  const token = newMailboxToken()
  const previousToken = ctx.getGroupMailboxTokenOverride(conversationId, ctx.myId)
  const targets = selectGroupRotationTargets(ctx.participantIds, ctx.myId, excludeUserId)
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
        (rollbackError) => console.warn('[Mailbox] Handle rollback notice failed:', rollbackError)
      )
    }
    throw error
  }
  return token
}

export async function clearMyGroupMailboxToken(conversationId: string): Promise<void> {
  const ctx = await groupContext(conversationId)
  if (!ctx) return
  const current = ctx.getGroupMailboxTokenOverride(conversationId, ctx.myId)
  if (!current) return
  const targets = selectGroupRotationTargets(ctx.participantIds, ctx.myId)
  const entries = await buildMailboxHandleEntries(conversationId, targets, null)
  try {
    await updateMailboxGrantHash(conversationId, ctx.membershipToken, null)
    await postMailboxHandleEntries(conversationId, entries)
  } catch (error) {
    const deliveredTargets = (error as MailboxHandlePostError).deliveredTargets ?? []
    await updateMailboxGrantHash(conversationId, ctx.membershipToken, current).catch(() => {})
    if (deliveredTargets.length > 0) {
      await postMailboxHandleControl(conversationId, deliveredTargets, current).catch(
        (rollbackError) => console.warn('[Mailbox] Unblock rollback notice failed:', rollbackError)
      )
    }
    throw error
  }
  await ctx.setGroupMailboxTokenOverride(conversationId, ctx.myId, null)
}
