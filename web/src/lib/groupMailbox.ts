// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { MAILBOX_TAG_LABEL, chunkMailboxItemsForPost, deriveMailboxTag } from './mailbox'
import {
  getDeliveryTokenMap,
  getGroupMailboxTokenForUser,
  getMyDeliveryToken,
  getMyGroupMailboxToken
} from '@lib/groupPseudonyms'
import { base64UrlToBytes, bytesToBase64Url } from './base64url'
import { createSealedSenderPayload } from './sealedSender'
import { createLogger } from './logger'

const logger = createLogger('lib/groupMailbox')

export { MAILBOX_TAG_LABEL, deriveMailboxTag }

// Matches the contract's 32 KiB control-item cap; a sealed v5 group key envelope is ~15 KiB JSON.
export const MAILBOX_MAX_PAYLOAD_BYTES = 32 * 1024

export function encodeMailboxPayload(value: unknown): string | null {
  const bytes = new TextEncoder().encode(JSON.stringify(value))
  if (bytes.length > MAILBOX_MAX_PAYLOAD_BYTES) return null
  return bytesToBase64Url(bytes)
}

export function decodeMailboxPayload<T = Record<string, unknown>>(payload: string): T | null {
  try {
    const bytes = base64UrlToBytes(payload)
    if (bytes.length === 0 || bytes.length > MAILBOX_MAX_PAYLOAD_BYTES) return null
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes))
    return parsed && typeof parsed === 'object' ? (parsed as T) : null
  } catch {
    return null
  }
}

export interface KeyEnvelopeInput {
  userId: string
  key: string
  targetDeviceKey?: string
  senderId?: string
  senderDeviceKey?: string
  senderSigningKeyV2?: string
}

export interface KeyEnvelopeSender {
  userId: string
  signingSecretKey: Uint8Array
  senderUsernameHash?: string
}

export async function postGroupKeyEnvelopes(
  conversationId: string,
  envelopes: readonly KeyEnvelopeInput[],
  skipUserIds?: ReadonlySet<string>,
  sender?: KeyEnvelopeSender
): Promise<Set<string>> {
  const delivered = new Set<string>()
  if (envelopes.length === 0 || !sender?.userId || !sender.signingSecretKey.length) return delivered

  const tokenMap = getDeliveryTokenMap(conversationId)
  const myToken = getMyGroupMailboxToken(conversationId) ?? getMyDeliveryToken(conversationId)
  if (!tokenMap || !myToken) return delivered
  const ownTag = await deriveMailboxTag(myToken)
  if (!ownTag) return delivered

  const items: Array<{ recipientTag: string; kind: 'KEY_ENVELOPE'; payload: string }> = []
  for (const envelope of envelopes) {
    if (!envelope.userId || !envelope.key) continue
    if (skipUserIds?.has(envelope.userId)) continue
    if (!envelope.targetDeviceKey || !envelope.senderDeviceKey || !envelope.senderSigningKeyV2) {
      continue
    }
    const tag = await deriveMailboxTag(
      getGroupMailboxTokenForUser(conversationId, envelope.userId) ?? tokenMap[envelope.userId]
    )
    if (!tag) continue
    const content = encodeMailboxPayload({
      k: envelope.key,
      t: envelope.targetDeviceKey,
      sp: envelope.senderId ?? sender.userId,
      sd: envelope.senderDeviceKey,
      ss2: envelope.senderSigningKeyV2
    })
    if (!content) continue
    try {
      const sealed = await createSealedSenderPayload({
        kind: 'KEY_ENVELOPE',
        senderUserId: sender.userId,
        senderDeviceKey: base64UrlToBytes(envelope.senderDeviceKey),
        senderSigningKeyV2: base64UrlToBytes(envelope.senderSigningKeyV2),
        ...(sender.senderUsernameHash ? { senderUsernameHash: sender.senderUsernameHash } : {}),
        signingSecretKey: sender.signingSecretKey,
        conversationId,
        content,
        recipientHandle: tag,
        recipientPqPublicKey: base64UrlToBytes(envelope.targetDeviceKey)
      })
      items.push({ recipientTag: tag, kind: 'KEY_ENVELOPE', payload: sealed.payload })
      delivered.add(envelope.userId)
    } catch (error) {
      logger.warn('[Mailbox] Key envelope seal failed:', error)
    }
  }
  if (items.length === 0) return delivered

  try {
    const { postOpaqueMailbox } = await import('./mailboxDelivery')
    let written = 0
    for (const chunk of chunkMailboxItemsForPost(items)) {
      const res = await postOpaqueMailbox(conversationId, chunk)
      written += res.duplicate ? chunk.length : Number(res?.written ?? 0)
    }
    if (written < items.length) {
      logger.warn(`[Mailbox] ${conversationId}: only ${written}/${items.length} items written`)
      return new Set()
    }
  } catch (error) {
    logger.warn('[Mailbox] Key envelope post failed, using the old path:', error)
    return new Set()
  }
  return delivered
}
