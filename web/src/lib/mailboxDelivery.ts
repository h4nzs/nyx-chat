// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Sealed message/receipt/view-once delivery over the opaque mailbox (docs/45 8C/8D).
// No request here uses account auth, cookies, transport tickets, or a conversation path.

import type { Message, SealedSenderKind } from '@nyx/shared'
import {
  asConversationId,
  asMessageId,
  asUserId,
  getParticipantUserId,
  SealedSenderError
} from '@nyx/shared'
import {
  dropPrivacyPassSendTokensForTag,
  ensurePrivacyPassSendProofForTag,
  takePrivacyPassSendProofForTag
} from './privacyPass'
import * as privacyPassModule from './privacyPass'
import {
  chunkMailboxItemsForPost,
  deriveMailboxTagSeed,
  deriveMailboxTag,
  deriveMailboxTagFromSeed,
  mailboxHandleEpoch,
  mailboxHandleEpochs,
  postMailboxItems,
  pullMailboxItems
} from './mailbox'
import {
  dropMailboxCredential,
  ensureMailboxCredential,
  getMailboxMemberTokenForConversation
} from './mailboxCredential'
import { createSealedSenderPayload, openSealedSenderPayload } from './sealedSender'
import { getOrCreateMailboxGrantToken } from './mailboxGrantSecret'
import {
  readSealedJson,
  readSealedStringMap,
  writeSealedJson,
  writeSealedStringMap
} from './storage/sealedKv'
import { base64UrlToBytes, bytesToBase64Url } from './base64url'
import { enqueueConversationJob } from './conversationQueue'
import { createLogger } from './logger'
import { markPerf, measurePerf } from './perfMarks'

const logger = createLogger('lib/mailboxDelivery')

type UnknownRecord = Record<string, unknown>

const OWN_TAG_MAX = 2000
const MAX_PAGES_PER_POLL = 8
const POLL_LIMIT = 200

const tagCursors = new Map<string, string>()
const processedSeq = new Set<string>()
const CURSORS_KEY = 'nyx_mailbox_cursors_v1'
const PROCESSED_KEY = 'nyx_mailbox_processed_v1'
let stateLoaded = false
let stateDirty = false
let loadPromise: Promise<void> | null = null
let activeConversationId: string | null = null
let wakeSender: ((tags: string[]) => void) | undefined
let lastWakeSignature: string | null = null
interface DeferredItemEntry {
  tag: string
  conversationId: string
  item: { seq: string; recipientTag: string; kind: string; payload: string }
}

const deferredItems = new Map<string, DeferredItemEntry>()
const DEFERRED_KEY = 'nyx_mailbox_deferred_v1'
const DEFERRED_MAX = 200
const DEFERRED_BACKOFF_START_MS = 5_000
const DEFERRED_BACKOFF_MAX_MS = 5 * 60_000
let deferredRetryAt = 0
let deferredBackoffMs = 0

interface PendingViewOnceOpened {
  conversationId: string
  messageId: string
  targetSenderId: string
}

const VIEW_ONCE_PENDING_KEY = 'nyx_mailbox_view_once_pending_v1'
const VIEW_ONCE_PENDING_MAX = 200
let pendingViewOnceOpened: PendingViewOnceOpened[] = []
let pendingViewOnceLoaded = false
let pendingViewOnceLoad: Promise<void> | null = null
let flushingViewOnceOpened = false

export function resetMailboxDeliveryForTests(): void {
  tagCursors.clear()
  processedSeq.clear()
  deferredItems.clear()
  tagSeedCache.clear()
  deferredRetryAt = 0
  deferredBackoffMs = 0
  pendingViewOnceOpened = []
  pendingViewOnceLoaded = false
  pendingViewOnceLoad = null
  flushingViewOnceOpened = false
  stateLoaded = false
  stateDirty = false
  loadPromise = null
  activeConversationId = null
  wakeSender = undefined
  lastWakeSignature = null
}

async function ensurePendingViewOnceLoaded(): Promise<void> {
  if (pendingViewOnceLoaded) return
  if (pendingViewOnceLoad) return pendingViewOnceLoad
  pendingViewOnceLoad = (async () => {
    const stored = await readSealedJson<unknown>(VIEW_ONCE_PENDING_KEY).catch(() => null)
    if (Array.isArray(stored)) {
      pendingViewOnceOpened = stored.filter(
        (entry): entry is PendingViewOnceOpened =>
          typeof entry === 'object' &&
          entry !== null &&
          typeof (entry as PendingViewOnceOpened).conversationId === 'string' &&
          typeof (entry as PendingViewOnceOpened).messageId === 'string' &&
          typeof (entry as PendingViewOnceOpened).targetSenderId === 'string'
      )
    }
    pendingViewOnceLoaded = true
  })()
  try {
    await pendingViewOnceLoad
  } finally {
    pendingViewOnceLoad = null
  }
}

async function persistPendingViewOnceOpened(): Promise<void> {
  await writeSealedJson(
    VIEW_ONCE_PENDING_KEY,
    pendingViewOnceOpened.length > 0 ? pendingViewOnceOpened : null
  ).catch(() => {})
}

async function queuePendingViewOnceOpened(entry: PendingViewOnceOpened): Promise<void> {
  await ensurePendingViewOnceLoaded().catch(() => {})
  if (
    !pendingViewOnceOpened.some(
      (item) => item.conversationId === entry.conversationId && item.messageId === entry.messageId
    )
  ) {
    pendingViewOnceOpened.push(entry)
    if (pendingViewOnceOpened.length > VIEW_ONCE_PENDING_MAX) {
      pendingViewOnceOpened = pendingViewOnceOpened.slice(-VIEW_ONCE_PENDING_MAX)
    }
  }
  await persistPendingViewOnceOpened()
}

async function ensureDeliveryStateLoaded(): Promise<void> {
  if (stateLoaded) return
  if (loadPromise) return loadPromise
  loadPromise = (async () => {
    const cursors = await readSealedStringMap(CURSORS_KEY)
    const processed = await readSealedJson<string[]>(PROCESSED_KEY)
    const deferred = await readSealedJson<Record<string, DeferredItemEntry>>(DEFERRED_KEY)
    for (const [tag, seq] of Object.entries(cursors)) {
      if (!tagCursors.has(tag)) tagCursors.set(tag, seq)
    }
    if (Array.isArray(processed)) {
      for (const seq of processed) {
        if (typeof seq === 'string' && seq.length > 0 && !processedSeq.has(seq)) {
          processedSeq.add(seq)
        }
      }
    }
    if (deferred && typeof deferred === 'object') {
      for (const [seq, entry] of Object.entries(deferred)) {
        if (
          typeof entry?.tag === 'string' &&
          typeof entry.conversationId === 'string' &&
          entry.item &&
          typeof entry.item.seq === 'string' &&
          typeof entry.item.recipientTag === 'string' &&
          typeof entry.item.kind === 'string' &&
          typeof entry.item.payload === 'string' &&
          !deferredItems.has(seq)
        ) {
          deferredItems.set(seq, entry)
        }
      }
    }
    stateLoaded = true
  })().finally(() => {
    loadPromise = null
  })
  return loadPromise
}

async function persistDeliveryState(): Promise<void> {
  if (!stateDirty) return
  stateDirty = false
  const cursors = Object.fromEntries(tagCursors.entries())
  const processed = Array.from(processedSeq)
  const deferred = Object.fromEntries(deferredItems.entries())
  try {
    await writeSealedStringMap(CURSORS_KEY, cursors)
    await writeSealedJson(PROCESSED_KEY, processed)
    await writeSealedJson(DEFERRED_KEY, deferred)
  } catch (error) {
    stateDirty = true
    throw error
  }
}

function rememberDeferredItem(
  tag: string,
  conversationId: string,
  item: { seq: string; recipientTag: string; kind: string; payload: string }
): boolean {
  if (!deferredItems.has(item.seq) && deferredItems.size >= DEFERRED_MAX) return false
  deferredItems.set(item.seq, { tag, conversationId, item })
  stateDirty = true
  return true
}

async function retryDeferredItems(
  tags: Map<string, unknown>,
  pruneMissing = true
): Promise<number> {
  if (deferredItems.size === 0 || Date.now() < deferredRetryAt) return 0
  let handled = 0
  let stillDeferred = false
  for (const [seq, entry] of Array.from(deferredItems.entries())) {
    if (!tags.has(entry.tag)) {
      if (pruneMissing) {
        deferredItems.delete(seq)
        stateDirty = true
      }
      continue
    }
    try {
      handled += await processPulledItem(entry.tag, entry.conversationId, entry.item)
      deferredItems.delete(seq)
      stateDirty = true
      rememberSeq(seq)
    } catch (error) {
      logger.warn('[Mailbox] Deferred sealed item could not be processed; keeping it:', error)
      stillDeferred = true
    }
  }
  if (stillDeferred) {
    deferredBackoffMs = Math.min(
      DEFERRED_BACKOFF_MAX_MS,
      deferredBackoffMs > 0 ? deferredBackoffMs * 2 : DEFERRED_BACKOFF_START_MS
    )
    deferredRetryAt = Date.now() + deferredBackoffMs
  } else {
    deferredBackoffMs = 0
    deferredRetryAt = 0
  }
  return handled
}

function rememberSeq(seq: string): void {
  if (processedSeq.has(seq)) return
  if (processedSeq.size >= OWN_TAG_MAX) {
    const oldest = processedSeq.values().next().value
    if (oldest !== undefined) processedSeq.delete(oldest)
  }
  processedSeq.add(seq)
  stateDirty = true
}

function advanceTagCursor(tag: string, seq: string): void {
  const current = tagCursors.get(tag)
  if (!current || BigInt(seq) > BigInt(current)) {
    tagCursors.set(tag, seq)
    stateDirty = true
  }
}

async function conversationStoreConversations(): Promise<
  Array<{ id: string; isGroup?: boolean; participants?: unknown[]; decryptedMetadata?: unknown }>
> {
  const { useConversationStore } = await import('@store/conversation')
  return useConversationStore.getState().conversations as unknown as Array<{
    id: string
    isGroup?: boolean
    participants?: unknown[]
    decryptedMetadata?: unknown
  }>
}

export async function mailboxTagForUser(
  conversationId: string,
  userId: string,
  epoch: number = mailboxHandleEpoch()
): Promise<string | undefined> {
  if (!conversationId || !userId) return undefined
  const conversations = await conversationStoreConversations()
  const conv = conversations.find((item) => item.id === conversationId)
  if (!conv) return undefined
  if (conv.isGroup) {
    const { getGroupMailboxTokenForUser, getBootstrapDeliveryToken } =
      await import('@lib/groupPseudonyms')
    let token = getGroupMailboxTokenForUser(conversationId, userId)
    if (!token) {
      const { useAuthStore } = await import('@store/auth')
      if (useAuthStore.getState().user?.id === userId) {
        token = getBootstrapDeliveryToken(conversationId)
      }
    }
    return token ? deriveMailboxTag(token, epoch) : undefined
  }
  const { getDirectMailboxToken, getMyDirectMailboxToken } = await import('./directMailbox')
  const { useAuthStore } = await import('@store/auth')
  const { getGroupMailboxTokenOverride } = await import('@lib/groupPseudonyms')
  const isMine = useAuthStore.getState().user?.id === userId
  const peerOverride = isMine ? undefined : getGroupMailboxTokenOverride(conversationId, userId)
  const token = isMine
    ? await getMyDirectMailboxToken(conversationId)
    : (peerOverride ?? (await getDirectMailboxToken(conversationId, userId)))
  return token ? deriveMailboxTag(token, epoch) : undefined
}

export async function ownMailboxTag(
  conversationId: string,
  epoch: number = mailboxHandleEpoch()
): Promise<string | undefined> {
  const { useAuthStore } = await import('@store/auth')
  const userId = useAuthStore.getState().user?.id
  if (!userId) return undefined
  return mailboxTagForUser(conversationId, userId, epoch)
}

async function resolveSenderUserId(conversationId: string, senderId: string): Promise<string> {
  const conversations = await conversationStoreConversations()
  const conv = conversations.find((item) => item.id === conversationId)
  if (!conv?.isGroup) return senderId
  const meta = conv.decryptedMetadata as
    | {
        pseudonymMap?: Record<string, string>
      }
    | undefined
  return meta?.pseudonymMap?.[senderId] ?? senderId
}

async function takeOwnProof(
  conversationId: string,
  ownTag: string
): Promise<{ proof: string; epoch: number }> {
  const existing = await takePrivacyPassSendProofForTag(conversationId, ownTag)
  if (existing) return existing
  const ensured = await ensurePrivacyPassSendProofForTag(conversationId, ownTag)
  if (!ensured) throw new Error('PP_PROOF_UNAVAILABLE')
  const taken = await takePrivacyPassSendProofForTag(conversationId, ownTag)
  if (!taken) throw new Error('PP_PROOF_UNAVAILABLE')
  return taken
}

export async function postOpaqueMailbox(
  conversationId: string,
  items: Array<{ recipientTag: string; kind: SealedSenderKind; payload: string }>,
  idempotencyKey?: string,
  silent = false
): Promise<{ written: number; duplicate?: boolean }> {
  if (items.length === 0) return { written: 0 }
  const ownTag = await ownMailboxTag(conversationId)
  if (!ownTag) throw new Error('MAILBOX_TAG_UNAVAILABLE')
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const grant = await takeOwnProof(conversationId, ownTag)
    try {
      const result = await postMailboxItems(items, {
        ppProof: grant.proof,
        ppTag: ownTag,
        ppEpoch: grant.epoch,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        ...(silent ? { silent: true } : {})
      })
      let prefetch: ((id: string, recipientTag: string) => void) | undefined
      try {
        const candidate = privacyPassModule.prefetchPrivacyPassSendProofForTag
        if (typeof candidate === 'function') prefetch = candidate
      } catch {}
      prefetch?.(conversationId, ownTag)
      return result
    } catch (error) {
      const code = (error as { code?: string }).code
      if (
        attempt === 0 &&
        (code === 'PP_PROOF_SPENT' ||
          code === 'PP_PROOF_REJECTED' ||
          code === 'PP_PROOF_REQUIRED' ||
          code === 'PP_EPOCH_MISMATCH')
      ) {
        await dropPrivacyPassSendTokensForTag(conversationId, ownTag).catch(() => {})
        continue
      }
      throw error
    }
  }
  throw new Error('PP_PROOF_UNAVAILABLE')
}

function participantPqPublicKey(
  conversation: { participants?: unknown[] },
  userId: string
): string | undefined {
  for (const raw of conversation.participants ?? []) {
    const participant = raw as UnknownRecord
    const id = String(
      participant.userId ??
        (participant.user as UnknownRecord | undefined)?.id ??
        participant.id ??
        ''
    )
    if (id !== userId) continue
    const user = (participant.user ?? participant) as UnknownRecord
    const devices = Array.isArray(user.devices) ? (user.devices as UnknownRecord[]) : []
    for (const device of devices) {
      if (typeof device.pqPublicKey === 'string' && device.pqPublicKey) return device.pqPublicKey
    }
    if (typeof user.pqPublicKey === 'string' && user.pqPublicKey) return user.pqPublicKey
    if (typeof participant.pqPublicKey === 'string' && participant.pqPublicKey) {
      return participant.pqPublicKey
    }
  }
  return undefined
}

async function senderKeyMaterial(): Promise<{
  senderUserId: string
  senderDeviceKey: Uint8Array
  senderSigningKeyV2: Uint8Array
  senderUsernameHash?: string
  signingSecretKey: Uint8Array
}> {
  const { useAuthStore } = await import('@store/auth')
  const { getMyPqIdentityKeyB64 } = await import('@utils/crypto')
  const { getKtIdentifier } = await import('@lib/keyStorage')
  const authUser = useAuthStore.getState().user
  const userId = authUser?.id
  const signing = await useAuthStore.getState().getSigningV2KeyPair()
  const deviceKeyB64 = await getMyPqIdentityKeyB64()
  if (!userId || !signing || !deviceKeyB64) throw new Error('SEALED_SENDER_KEYS_UNAVAILABLE')
  // Signing checks compare the raw KT identifier; the account payload is the peppered hash.
  const authHash =
    typeof authUser?.usernameHash === 'string' && /^[A-Za-z0-9_-]{43}$/.test(authUser.usernameHash)
      ? authUser.usernameHash
      : undefined
  const rawUsernameHash = (await getKtIdentifier().catch(() => undefined)) ?? authHash
  const senderUsernameHash =
    typeof rawUsernameHash === 'string' && /^[A-Za-z0-9_-]{43}$/.test(rawUsernameHash)
      ? rawUsernameHash
      : undefined
  return {
    senderUserId: userId,
    senderDeviceKey: base64UrlToBytes(deviceKeyB64),
    senderSigningKeyV2: new Uint8Array(signing.publicKey),
    ...(senderUsernameHash ? { senderUsernameHash } : {}),
    signingSecretKey: new Uint8Array(signing.secretKey)
  }
}

export async function buildSealedItemForUser(
  conversationId: string,
  targetUserId: string,
  kind: SealedSenderKind,
  content: string,
  targetPqPublicKeyOverride?: string
): Promise<{ recipientTag: string; kind: SealedSenderKind; payload: string } | undefined> {
  const conversations = await conversationStoreConversations()
  const conv = conversations.find((item) => item.id === conversationId)
  if (!conv) return undefined
  const tag = await mailboxTagForUser(conversationId, targetUserId)
  const targetKey =
    participantPqPublicKey(conv, targetUserId) ??
    targetPqPublicKeyOverride ??
    (await lookupUserPqPublicKey(targetUserId))
  if (!tag || !targetKey) return undefined
  const keys = await senderKeyMaterial()
  const sealed = await createSealedSenderPayload({
    kind,
    senderUserId: keys.senderUserId,
    senderDeviceKey: keys.senderDeviceKey,
    senderSigningKeyV2: keys.senderSigningKeyV2,
    ...(keys.senderUsernameHash ? { senderUsernameHash: keys.senderUsernameHash } : {}),
    signingSecretKey: keys.signingSecretKey,
    conversationId,
    content,
    recipientHandle: tag,
    recipientPqPublicKey: base64UrlToBytes(targetKey)
  })
  return { recipientTag: tag, kind, payload: sealed.payload }
}

// Use the sealed local contact cache; an account API lookup would link recipient to sender.
async function lookupUserPqPublicKey(userId: string): Promise<string | undefined> {
  try {
    const { getContact } = await import('./contactStore')
    const contact = await getContact(userId)
    return typeof contact?.pqPublicKey === 'string' && contact.pqPublicKey
      ? contact.pqPublicKey
      : undefined
  } catch {
    return undefined
  }
}

export function prefetchOwnMailboxProof(conversationId: string): void {
  void ownMailboxTag(conversationId)
    .then((tag) => {
      if (!tag) return
      let prefetch: ((id: string, recipientTag: string) => void) | undefined
      try {
        const candidate = privacyPassModule.prefetchPrivacyPassSendProofForTag
        if (typeof candidate === 'function') prefetch = candidate
      } catch {}
      prefetch?.(conversationId, tag)
    })
    .catch(() => {})
}

export async function sendSealedMessage(
  conversationId: string,
  payload: {
    id: string
    content: string
    sessionId?: string | null
    expiresAt?: string | null
    repliedToId?: string
    isViewOnce?: boolean
    silent?: boolean
    deleteSecret?: string
    idempotencyKey?: string
  }
): Promise<{ id: string; createdAt: string; delivered: number; missingRecipients: string[] }> {
  const conversations = await conversationStoreConversations()
  const conv = conversations.find((item) => item.id === conversationId)
  if (!conv) throw new Error('CONVERSATION_NOT_FOUND')
  const { useAuthStore } = await import('@store/auth')
  const me = useAuthStore.getState().user?.id
  if (!me) throw new Error('AUTH_REQUIRED')
  const { ensureMyPseudonym } = await import('@utils/crypto')
  const p = (conv as { participants?: Array<Record<string, unknown>> }).participants ?? []
  const recipients = p
    .map((participant) => getParticipantUserId(participant as never))
    .filter((id) => typeof id === 'string' && id.length > 0 && id !== me)
  if (recipients.length === 0) throw new Error('NO_RECIPIENTS')
  const createdAt = new Date().toISOString()
  const senderPseudonym = conv.isGroup ? await ensureMyPseudonym(conversationId) : undefined
  const innerContent = JSON.stringify({
    v: 1,
    id: payload.id,
    content: payload.content,
    sessionId: payload.sessionId ?? null,
    expiresAt: payload.expiresAt ?? null,
    ...(payload.repliedToId ? { repliedToId: payload.repliedToId } : {}),
    ...(payload.isViewOnce ? { isViewOnce: true } : {}),
    ...(payload.deleteSecret ? { deleteSecret: payload.deleteSecret } : {}),
    ...(senderPseudonym ? { sp: senderPseudonym } : {}),
    createdAt
  })
  const uniqueRecipients = Array.from(new Set(recipients))
  const items: Array<{ recipientTag: string; kind: SealedSenderKind; payload: string }> = []
  const sealedRecipients = new Set<string>()
  const missing: string[] = []
  const sealForRecipient = async (
    targetUserId: string,
    targetPqPublicKeyOverride?: string
  ): Promise<boolean> => {
    try {
      const item = await buildSealedItemForUser(
        conversationId,
        targetUserId,
        'MESSAGE',
        innerContent,
        targetPqPublicKeyOverride
      )
      if (!item) return false
      items.push(item)
      sealedRecipients.add(targetUserId)
      return true
    } catch (error) {
      logger.warn('[Mailbox] Sealed message seal failed for one recipient:', error)
      return false
    }
  }

  // Resolve sender material and recipient targets once, then seal payloads in parallel.
  let senderKeys: Awaited<ReturnType<typeof senderKeyMaterial>> | null = null
  try {
    senderKeys = await senderKeyMaterial()
  } catch (error) {
    logger.warn('[Mailbox] Sealed sender material unavailable:', error)
  }
  const candidates: Array<{ targetUserId: string; tag: string; targetKey: string }> = []
  for (const targetUserId of uniqueRecipients) {
    try {
      const tag = await mailboxTagForUser(conversationId, targetUserId)
      const targetKey =
        participantPqPublicKey(conv, targetUserId) ?? (await lookupUserPqPublicKey(targetUserId))
      if (!tag || !targetKey || !senderKeys) {
        missing.push(targetUserId)
        continue
      }
      candidates.push({ targetUserId, tag, targetKey })
    } catch (error) {
      logger.warn('[Mailbox] Sealed message seal failed for one recipient:', error)
      missing.push(targetUserId)
    }
  }
  const sealed = await Promise.all(
    candidates.map(async ({ targetUserId, tag, targetKey }) => {
      try {
        const sealedPayload = await createSealedSenderPayload({
          kind: 'MESSAGE',
          senderUserId: senderKeys!.senderUserId,
          senderDeviceKey: senderKeys!.senderDeviceKey,
          senderSigningKeyV2: senderKeys!.senderSigningKeyV2,
          ...(senderKeys!.senderUsernameHash
            ? { senderUsernameHash: senderKeys!.senderUsernameHash }
            : {}),
          signingSecretKey: senderKeys!.signingSecretKey,
          conversationId,
          content: innerContent,
          recipientHandle: tag,
          recipientPqPublicKey: base64UrlToBytes(targetKey)
        })
        return {
          targetUserId,
          item: { recipientTag: tag, kind: 'MESSAGE' as const, payload: sealedPayload.payload }
        }
      } catch (error) {
        logger.warn('[Mailbox] Sealed message seal failed for one recipient:', error)
        return null
      }
    })
  )
  sealed.forEach((result, index) => {
    if (!result) {
      missing.push(candidates[index]!.targetUserId)
      return
    }
    items.push(result.item)
    sealedRecipients.add(result.targetUserId)
  })
  // A cold group roster can lack a participant's PQ key; look it up once and retry.
  for (const targetUserId of missing.slice()) {
    const freshKey = await lookupUserPqPublicKey(targetUserId)
    if (!freshKey) continue
    if (await sealForRecipient(targetUserId, freshKey)) {
      missing.splice(missing.indexOf(targetUserId), 1)
    }
  }
  if (items.length === 0) throw new Error('NO_DELIVERABLE_RECIPIENTS')
  let written = 0
  const chunks = chunkMailboxItemsForPost(items)
  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
    const chunk = chunks[chunkIndex]!
    const chunkKey = payload.idempotencyKey ? `${payload.idempotencyKey}:${chunkIndex}` : undefined
    const result = await postOpaqueMailbox(conversationId, chunk, chunkKey, payload.silent === true)
    written += result.duplicate ? chunk.length : Number(result.written ?? 0)
  }
  if (written < items.length) throw new Error('MAILBOX_PARTIAL_WRITE')
  markMailboxActive()
  return {
    id: payload.id,
    createdAt,
    delivered: items.length,
    missingRecipients: uniqueRecipients.filter((id) => !sealedRecipients.has(id))
  }
}

export async function sendSealedReceipt(
  conversationId: string,
  targetSenderId: string,
  ciphertext: string
): Promise<void> {
  const targetUserId = await resolveSenderUserId(conversationId, targetSenderId)
  const item = await buildSealedItemForUser(
    conversationId,
    targetUserId,
    'RECEIPT',
    JSON.stringify({ v: 1, ciphertext })
  )
  if (!item) throw new Error('RECEIPT_RECIPIENT_UNAVAILABLE')
  const result = await postOpaqueMailbox(conversationId, [item])
  if (result.written < 1) throw new Error('MAILBOX_PARTIAL_WRITE')
}

async function postViewOnceOpened(
  conversationId: string,
  messageId: string,
  targetSenderId: string
): Promise<void> {
  const targetUserId = await resolveSenderUserId(conversationId, targetSenderId)
  const item = await buildSealedItemForUser(
    conversationId,
    targetUserId,
    'VIEW_ONCE',
    JSON.stringify({ v: 1, messageId, conversationId })
  )
  if (!item) throw new Error('VIEW_ONCE_RECIPIENT_UNAVAILABLE')
  const result = await postOpaqueMailbox(conversationId, [item])
  if (result.written < 1) throw new Error('MAILBOX_PARTIAL_WRITE')
}

export async function sendSealedViewOnceOpened(
  conversationId: string,
  messageId: string,
  targetSenderId: string
): Promise<void> {
  try {
    await postViewOnceOpened(conversationId, messageId, targetSenderId)
  } catch (error) {
    await queuePendingViewOnceOpened({ conversationId, messageId, targetSenderId })
    throw error
  }
}

export async function flushPendingViewOnceOpened(): Promise<void> {
  if (flushingViewOnceOpened) return
  await ensurePendingViewOnceLoaded().catch(() => {})
  if (pendingViewOnceOpened.length === 0) return
  flushingViewOnceOpened = true
  try {
    const remaining: PendingViewOnceOpened[] = []
    for (const entry of pendingViewOnceOpened) {
      try {
        await postViewOnceOpened(entry.conversationId, entry.messageId, entry.targetSenderId)
      } catch (error) {
        remaining.push(entry)
        logger.warn('[Mailbox] View-once open report retry failed:', error)
      }
    }
    pendingViewOnceOpened = remaining
    await persistPendingViewOnceOpened()
  } finally {
    flushingViewOnceOpened = false
  }
}

interface OwnTagInfo {
  conversationId: string
  grantToken: string
}

interface TagSeedCacheEntry {
  token: string
  seed: string
  tags: Map<number, string>
}

const tagSeedCache = new Map<string, TagSeedCacheEntry>()

async function collectOwnTags(
  onlyConversationIds?: ReadonlySet<string>
): Promise<Map<string, OwnTagInfo>> {
  const { useAuthStore } = await import('@store/auth')
  const me = useAuthStore.getState().user?.id
  const tags = new Map<string, OwnTagInfo>()
  if (!me) return tags
  const epochs = mailboxHandleEpochs()
  const conversations = await conversationStoreConversations()
  const activeIds = new Set(conversations.map((conv) => conv.id))
  for (const id of tagSeedCache.keys()) {
    if (!activeIds.has(id)) tagSeedCache.delete(id)
  }
  for (const conv of conversations) {
    if (onlyConversationIds && !onlyConversationIds.has(conv.id)) continue
    const token = await getMailboxMemberTokenForConversation(conv.id)
    if (!token) continue
    let entry = tagSeedCache.get(conv.id)
    if (!entry || entry.token !== token) {
      entry = { token, seed: await deriveMailboxTagSeed(token), tags: new Map() }
      tagSeedCache.set(conv.id, entry)
    }
    const grantToken = await getOrCreateMailboxGrantToken(conv.id)
    for (const epoch of epochs) {
      let tag = entry.tags.get(epoch)
      if (!tag) {
        tag = await deriveMailboxTagFromSeed(entry.seed, epoch)
        entry.tags.set(epoch, tag)
      }
      tags.set(tag, { conversationId: conv.id, grantToken })
    }
  }
  return tags
}

async function processPulledItem(
  tag: string,
  conversationId: string,
  item: { payload: string; kind: string; seq: string }
): Promise<number> {
  const { useAuthStore } = await import('@store/auth')
  const privateKey = (await useAuthStore.getState().getPqEncryptionKeyPair()).privateKey
  let opened: Awaited<ReturnType<typeof openSealedSenderPayload>>
  try {
    opened = await openSealedSenderPayload({
      payload: item.payload,
      recipientHandle: tag,
      recipientPqPrivateKey: privateKey
    })
  } catch (error) {
    const code = (error as { code?: string }).code
    if (code !== 'SEALED_SENDER_REPLAY') {
      logger.warn('[Mailbox] Sealed item could not be opened:', error)
    }
    return 0
  }
  if (!opened.senderVerified) {
    logger.warn('[Mailbox] Sealed item sender is not verified:', opened.trustReason)
    throw new SealedSenderError(
      'SEALED_SENDER_UNVERIFIED',
      opened.trustReason ?? 'sender_trust_unavailable'
    )
  }
  if (opened.inner.conversationId !== conversationId) {
    logger.warn('[Mailbox] Sealed item conversation mismatch')
    return 0
  }
  // Keep the verified sender device key locally so a reply can seal without an account lookup.
  if (opened.inner.senderUserId !== useAuthStore.getState().user?.id) {
    try {
      const { upsertContact } = await import('./contactStore')
      await upsertContact({
        userId: opened.inner.senderUserId,
        conversationId,
        pqPublicKey: bytesToBase64Url(opened.inner.senderDeviceKey)
      })
    } catch (error) {
      logger.warn('[Mailbox] Failed to cache sender device key:', error)
    }
  }
  const isGroup = await (async () => {
    const conversations = await conversationStoreConversations()
    return conversations.find((c) => c.id === conversationId)?.isGroup === true
  })()

  if (opened.envelope.kind === 'KEY_ENVELOPE') {
    const { decodeMailboxPayload } = await import('./groupMailbox')
    const envelope = decodeMailboxPayload<{
      k?: string
      t?: string
      sp?: string
      sd?: string
      ss2?: string
    }>(opened.inner.content)
    if (!envelope?.k || !envelope.sp) return 0
    const { getMyPqIdentityKeyB64 } = await import('@utils/crypto')
    const myDevice = await getMyPqIdentityKeyB64().catch(() => undefined)
    if (envelope.t && envelope.t !== myDevice) return 0
    const { storeReceivedSessionKey } = await import('@utils/crypto')
    await storeReceivedSessionKey({
      conversationId,
      encryptedKey: envelope.k,
      type: 'GROUP_KEY',
      senderId: envelope.sp,
      senderDeviceKey: opened.inner.senderDeviceKey.length
        ? (await import('./base64url')).bytesToBase64Url(opened.inner.senderDeviceKey)
        : undefined,
      senderSigningKeyV2: opened.inner.senderSigningKeyV2.length
        ? (await import('./base64url')).bytesToBase64Url(opened.inner.senderSigningKeyV2)
        : undefined
    })
    // An offline invitee has no metadata yet; fetch it now that the key is stored.
    try {
      const { fetchConversationMetadata } = await import('./conversationAuth')
      const serverConv = await fetchConversationMetadata<{ encryptedMetadata?: string }>(
        conversationId
      )
      if (serverConv?.encryptedMetadata) {
        const { useConversationStore } = await import('@store/conversation')
        await useConversationStore
          .getState()
          .updateConversation(conversationId, { encryptedMetadata: serverConv.encryptedMetadata })
      }
    } catch (error) {
      logger.warn('[Mailbox] Invited group metadata refresh failed:', error)
    }
    try {
      const { requestGroupMailboxHandlesIfNeeded } = await import('./groupMailboxRotation')
      await requestGroupMailboxHandlesIfNeeded(conversationId)
    } catch (error) {
      logger.warn('[Mailbox] Group handle request failed:', error)
    }
    return 1
  }

  if (opened.envelope.kind === 'MESSAGE') {
    let body: {
      id?: string
      content?: string
      sessionId?: string | null
      expiresAt?: string | null
      repliedToId?: string
      isViewOnce?: boolean
      deleteSecret?: string
      sp?: string
      createdAt?: string
    }
    try {
      body = JSON.parse(opened.inner.content) as typeof body
    } catch {
      return 0
    }
    if (!body.id || typeof body.content !== 'string') return 0
    const authState = useAuthStore.getState() as {
      user?: { id?: string }
      blockedUserIds?: string[]
    }
    const senderUserId = opened.inner.senderUserId
    if (
      Array.isArray(authState.blockedUserIds) &&
      authState.blockedUserIds.includes(senderUserId)
    ) {
      return 0
    }
    let senderId = senderUserId
    if (isGroup && body.sp) {
      const { getPseudonymMap, resolvePseudonymToUserId } = await import('./groupPseudonyms')
      if (!getPseudonymMap(conversationId)) {
        const { requestGroupMetadataSync } = await import('./groupMetadataEvents')
        await requestGroupMetadataSync(conversationId)
        const retryError = new Error('GROUP_PSEUDONYM_MAP_MISSING') as Error & { code: string }
        retryError.code = 'GROUP_PSEUDONYM_MAP_MISSING'
        throw retryError
      }
      if (resolvePseudonymToUserId(conversationId, body.sp) !== senderUserId) {
        logger.warn('[Mailbox] Group sender pseudonym does not match verified sender')
        return 0
      }
      senderId = body.sp
    }
    const { useMessageStore } = await import('@store/message')
    const { useConversationStore } = await import('@store/conversation')
    let requestStatus: 'PENDING' | 'ACCEPTED' | 'DECLINED' | undefined
    if (!isGroup && senderUserId !== authState.user?.id) {
      const messageState = useMessageStore.getState() as {
        messageRequests?: Record<string, 'PENDING' | 'ACCEPTED' | 'DECLINED'>
        refreshMessageRequest?: (
          id: string
        ) => Promise<'PENDING' | 'ACCEPTED' | 'DECLINED' | undefined>
      }
      requestStatus = messageState.messageRequests?.[conversationId]
      if (!requestStatus && typeof messageState.refreshMessageRequest === 'function') {
        requestStatus = await messageState
          .refreshMessageRequest(conversationId)
          .catch(() => undefined)
      }
      if (requestStatus === 'DECLINED') return 0
    }
    const msgForStore = {
      id: asMessageId(body.id),
      type: 'USER' as const,
      conversationId: asConversationId(conversationId),
      senderId: asUserId(senderId),
      sender: { id: asUserId(opened.inner.senderUserId) },
      content: body.content,
      sessionId: body.sessionId ?? null,
      createdAt: body.createdAt ?? new Date().toISOString(),
      repliedToId: body.repliedToId ? asMessageId(body.repliedToId) : undefined,
      expiresAt: body.expiresAt ?? null,
      isViewOnce: body.isViewOnce === true,
      reactions: [] as Message['reactions'],
      ...(body.deleteSecret ? { deleteSecret: body.deleteSecret } : {})
    } as Message
    const addState = useMessageStore.getState() as {
      messages?: Record<string, Array<{ id: unknown }>>
      addIncomingMessage: (conversationId: string, message: Message) => Promise<Message | null>
    }
    markPerf('incoming:decrypt:start')
    const msg = await addState.addIncomingMessage(conversationId, msgForStore)
    markPerf('incoming:decrypt:end')
    measurePerf('incoming:decrypt', 'incoming:decrypt:start', 'incoming:decrypt:end')
    if (!msg) return 0
    if (requestStatus !== 'PENDING') {
      useConversationStore.getState().updateConversationLastMessage(conversationId, msg)
    }
    return 1
  }

  if (opened.envelope.kind === 'RECEIPT') {
    let body: { ciphertext?: string }
    try {
      body = JSON.parse(opened.inner.content) as { ciphertext?: string }
    } catch {
      return 0
    }
    if (!body.ciphertext) return 0
    const { applyIncomingReceiptContent } = await import('@lib/deliveryReceipts')
    const ciphertext = body.ciphertext
    const applied = await enqueueConversationJob(conversationId, 'mailbox:receipt', () =>
      applyIncomingReceiptContent(conversationId, ciphertext, isGroup)
    )
    return applied ? 1 : 0
  }

  if (opened.envelope.kind === 'VIEW_ONCE') {
    let body: { messageId?: string }
    try {
      body = JSON.parse(opened.inner.content) as { messageId?: string }
    } catch {
      return 0
    }
    const messageId = body.messageId
    if (!messageId) return 0
    const authState = useAuthStore.getState() as {
      user?: { id?: string }
      blockedUserIds?: string[]
    }
    const senderUserId = opened.inner.senderUserId
    if (
      Array.isArray(authState.blockedUserIds) &&
      authState.blockedUserIds.includes(senderUserId)
    ) {
      return 0
    }
    return enqueueConversationJob(conversationId, 'mailbox:view_once', async () => {
      const { useMessageStore } = await import('@store/message')
      const messageState = useMessageStore.getState() as {
        markViewOnceOpenedByPeer?: (conversationId: string, messageId: string) => Promise<boolean>
      }
      const me = authState.user?.id
      if (!me) return 0
      if (!senderUserId || senderUserId === String(me)) {
        logger.warn('[Mailbox] Ignoring VIEW_ONCE control from the message owner')
        return 0
      }
      const conversations = await conversationStoreConversations()
      const conversation = conversations.find((c) => c.id === conversationId)
      const participantIds = (conversation?.participants ?? [])
        .map((participant) => getParticipantUserId(participant as never))
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
      if (!participantIds.includes(senderUserId)) {
        logger.warn('[Mailbox] Ignoring VIEW_ONCE control from a non-participant')
        return 0
      }
      if (!isGroup) {
        const peerId = participantIds.find((id) => id !== String(me))
        if (!peerId || senderUserId !== peerId) {
          logger.warn('[Mailbox] Ignoring VIEW_ONCE control from a non-peer')
          return 0
        }
      }
      const marked = await messageState.markViewOnceOpenedByPeer?.(conversationId, messageId)
      if (!marked) {
        logger.warn(
          '[Mailbox] Ignoring VIEW_ONCE control for a message I did not send or that is not view-once'
        )
        return 0
      }
      return 1
    })
  }

  if (opened.envelope.kind === 'META') {
    let body: { metadata?: unknown }
    try {
      body = JSON.parse(opened.inner.content) as typeof body
    } catch {
      return 0
    }
    if (body?.metadata !== true) return 0
    const authState = useAuthStore.getState() as { blockedUserIds?: string[] }
    if (
      Array.isArray(authState.blockedUserIds) &&
      authState.blockedUserIds.includes(opened.inner.senderUserId)
    ) {
      return 0
    }
    const { requestGroupMetadataSync } = await import('./groupMetadataEvents')
    await requestGroupMetadataSync(conversationId)
    return 0
  }

  if (opened.envelope.kind === 'COVER') {
    let body: { requestHandles?: unknown; mailboxHandle?: { token?: unknown } }
    try {
      body = JSON.parse(opened.inner.content) as typeof body
    } catch {
      return 0
    }
    const authState = useAuthStore.getState() as { blockedUserIds?: string[] }
    if (
      Array.isArray(authState.blockedUserIds) &&
      authState.blockedUserIds.includes(opened.inner.senderUserId)
    ) {
      return 0
    }
    if (body?.requestHandles === true) {
      try {
        const { sendOwnMailboxHandleToMember } = await import('./groupMailboxRotation')
        await sendOwnMailboxHandleToMember(conversationId, opened.inner.senderUserId)
      } catch (error) {
        logger.warn('[Mailbox] Sending my rotated handle to requester failed:', error)
        const retryError = new Error('MAILBOX_HANDLE_REPLY_FAILED') as Error & { code: string }
        retryError.code = 'MAILBOX_HANDLE_REPLY_FAILED'
        throw retryError
      }
      return 0
    }
    const handle = body?.mailboxHandle
    if (!handle || !('token' in handle)) return 0
    const token =
      typeof handle.token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(handle.token)
        ? handle.token
        : null
    const { setGroupMailboxTokenOverride } = await import('./groupPseudonyms')
    await setGroupMailboxTokenOverride(conversationId, opened.inner.senderUserId, token)
    return 0
  }

  return 0
}

export async function sendSealedCover(conversationId: string): Promise<void> {
  const { useAuthStore } = await import('@store/auth')
  const me = useAuthStore.getState().user?.id
  if (!me) throw new Error('AUTH_REQUIRED')
  const item = await buildSealedItemForUser(
    conversationId,
    me,
    'COVER',
    JSON.stringify({ v: 1, ts: Date.now() })
  )
  if (!item) throw new Error('COVER_RECIPIENT_UNAVAILABLE')
  const result = await postOpaqueMailbox(conversationId, [item])
  if (!result.duplicate && Number(result.written ?? 0) < 1) {
    throw new Error('MAILBOX_PARTIAL_WRITE')
  }
}

export async function pollOwnMailboxOnce(
  options: { conversationIds?: readonly string[] | null } = {}
): Promise<number> {
  markPerf('mailbox:poll:start')
  const { flushPendingGroupMetadataSync } = await import('./groupMetadataEvents')
  await flushPendingGroupMetadataSync()
  await ensureDeliveryStateLoaded()
  const onlyIds =
    Array.isArray(options.conversationIds) && options.conversationIds.length > 0
      ? new Set(options.conversationIds)
      : null
  const tags = await collectOwnTags(onlyIds ?? undefined)
  if (!onlyIds) {
    for (const tag of tagCursors.keys()) {
      if (!tags.has(tag)) {
        tagCursors.delete(tag)
        stateDirty = true
      }
    }
    pushWakeSubscription(tags)
  }
  if (tags.size === 0) {
    await persistDeliveryState()
    return 0
  }
  const credentials = new Map<string, string>()
  for (const [tag, info] of tags.entries()) {
    const credential = await ensureMailboxCredential(info.conversationId, tag).catch(
      () => undefined
    )
    if (credential) credentials.set(tag, credential)
  }
  if (credentials.size === 0) {
    await persistDeliveryState()
    return 0
  }
  await flushPendingViewOnceOpened()
  let handled = await retryDeferredItems(tags, !onlyIds)
  let stop = false
  for (let pageIndex = 0; pageIndex < MAX_PAGES_PER_POLL && !stop; pageIndex += 1) {
    const tagList = Array.from(credentials.keys())
    if (tagList.length === 0) break
    const groups = new Map<string | undefined, string[]>()
    for (const tag of tagList) {
      const cursor = tagCursors.get(tag)
      const group = groups.get(cursor) ?? []
      group.push(tag)
      groups.set(cursor, group)
    }
    const items: Array<{
      seq: string
      recipientTag: string
      kind: string
      payload: string
    }> = []
    let anyTruncated = false
    for (const [cursor, groupTags] of groups.entries()) {
      for (let i = 0; i < groupTags.length; i += 32) {
        let batch = groupTags.slice(i, i + 32)
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            const page = await pullMailboxItems(batch, {
              credentials: batch.map((tag) => ({
                tag,
                credential: credentials.get(tag)!,
                grantToken: tags.get(tag)!.grantToken
              })),
              ...(cursor ? { after: cursor } : {}),
              limit: POLL_LIMIT
            })
            if (page.truncated) anyTruncated = true
            for (const item of page.items) {
              if (!tags.has(item.recipientTag)) continue
              items.push(item)
            }
            break
          } catch (error) {
            const status = (error as { status?: number }).status
            if (attempt === 0 && (status === 401 || status === 403)) {
              const refreshed: string[] = []
              for (const tag of batch) {
                const info = tags.get(tag)!
                await dropMailboxCredential(info.conversationId, tag).catch(() => {})
                credentials.delete(tag)
                const credential = await ensureMailboxCredential(info.conversationId, tag).catch(
                  () => undefined
                )
                if (credential) {
                  credentials.set(tag, credential)
                  refreshed.push(tag)
                }
              }
              if (refreshed.length === 0) break
              batch = refreshed
              continue
            }
            throw error
          }
        }
      }
    }
    if (items.length === 0) break
    items.sort((a, b) => {
      if (activeConversationId) {
        const aActive = tags.get(a.recipientTag)?.conversationId === activeConversationId ? 0 : 1
        const bActive = tags.get(b.recipientTag)?.conversationId === activeConversationId ? 0 : 1
        if (aActive !== bActive) return aActive - bActive
      }
      const left = BigInt(a.seq)
      const right = BigInt(b.seq)
      return left < right ? -1 : left > right ? 1 : 0
    })
    for (const item of items) {
      const info = tags.get(item.recipientTag)
      if (!info) continue
      if (processedSeq.has(item.seq)) {
        advanceTagCursor(item.recipientTag, item.seq)
        continue
      }
      try {
        handled += await processPulledItem(item.recipientTag, info.conversationId, item)
        rememberSeq(item.seq)
        advanceTagCursor(item.recipientTag, item.seq)
      } catch (error) {
        // Parse failures return 0 above; a throw is trust, metadata, storage or
        // crypto state that can clear on a later poll, so never drop the item.
        if (!rememberDeferredItem(item.recipientTag, info.conversationId, item)) {
          logger.warn('[Mailbox] Deferred queue full; cursor held for retry')
          stop = true
          break
        }
        rememberSeq(item.seq)
        advanceTagCursor(item.recipientTag, item.seq)
        logger.warn('[Mailbox] Sealed item deferred for a later poll:', error)
      }
    }
    if (stop || !anyTruncated) break
  }
  await persistDeliveryState()
  markPerf('mailbox:poll:end')
  measurePerf('mailbox:poll', 'mailbox:poll:start', 'mailbox:poll:end')
  return handled
}

function pushWakeSubscription(tags: Map<string, OwnTagInfo>): void {
  if (!wakeSender) return
  const sorted = [...tags.keys()].sort()
  const signature = sorted.join(',')
  if (signature === lastWakeSignature) return
  try {
    wakeSender(sorted)
    lastWakeSignature = signature
  } catch (error) {
    lastWakeSignature = null
    logger.warn('[Mailbox] Realtime wake subscribe failed:', error)
  }
}

export function setMailboxWakeSender(sender: ((tags: string[]) => void) | undefined): void {
  wakeSender = sender
  lastWakeSignature = null
}

export async function refreshMailboxWakeSubscription(force = false): Promise<void> {
  if (!wakeSender) return
  if (force) lastWakeSignature = null
  const tags = await collectOwnTags()
  pushWakeSubscription(tags)
}

// Only the open conversation gets the fast poll; all tags still refresh on the full tick.
export function setActiveConversation(conversationId: string | null): void {
  if (activeConversationId === conversationId) return
  activeConversationId = conversationId
  if (conversationId) {
    if (requestImmediatePoll) requestImmediatePoll('active')
    else wakeActiveLoop?.()
  }
}

export interface MailboxDeliveryLoopOptions {
  intervalMs?: number
  poll?: () => Promise<number>
  pollActive?: (conversationId: string) => Promise<number>
  pollWhenHidden?: boolean
}

const INITIAL_POLL_DELAY_MS = 1_500
const ADAPTIVE_ACTIVE_INTERVAL_MS = 2_000
const ADAPTIVE_IDLE_INTERVAL_MS = 15_000
const ADAPTIVE_ACTIVE_WINDOW_MS = 60_000
const POLL_JITTER_RATIO = 0.15

let wakeActiveLoop: (() => void) | undefined
let pollNowActiveLoop: (() => void) | undefined
let requestImmediatePoll: ((kind: 'full' | 'active') => void) | undefined

// New conversations and foreground transitions must shorten the idle poll delay.
export function markMailboxActive(): void {
  wakeActiveLoop?.()
}

// Push/transport wakeups poll all tags at once instead of waiting for the timer.
export function pollMailboxNow(): void {
  if (requestImmediatePoll) requestImmediatePoll('full')
  else if (pollNowActiveLoop) pollNowActiveLoop()
  else wakeActiveLoop?.()
}

function withPollJitter(delayMs: number): number {
  const factor = 1 - POLL_JITTER_RATIO / 2 + Math.random() * POLL_JITTER_RATIO
  return Math.round(delayMs * factor)
}

export function startMailboxDeliveryLoop(options: MailboxDeliveryLoopOptions = {}): () => void {
  const fixedIntervalMs =
    options.intervalMs === undefined ? undefined : Math.max(2_000, options.intervalMs)
  const pollAll = options.poll ?? (() => pollOwnMailboxOnce())
  const pollActive =
    options.pollActive ??
    (options.poll
      ? () => options.poll!()
      : (conversationId: string) => pollOwnMailboxOnce({ conversationIds: [conversationId] }))
  const pollWhenHidden = options.pollWhenHidden === true
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  let lastActivityAt = 0
  let lastFullPollAt = 0
  let immediateKind: 'full' | 'active' | null = null

  const isHidden = (): boolean =>
    fixedIntervalMs === undefined &&
    !pollWhenHidden &&
    typeof document !== 'undefined' &&
    document.visibilityState === 'hidden'

  const clearTimer = () => {
    if (timer) clearTimeout(timer)
    timer = undefined
  }

  const nextDelay = (): number => {
    if (fixedIntervalMs !== undefined) return fixedIntervalMs
    if (activeConversationId) return withPollJitter(ADAPTIVE_ACTIVE_INTERVAL_MS)
    return withPollJitter(
      Date.now() - lastActivityAt < ADAPTIVE_ACTIVE_WINDOW_MS
        ? ADAPTIVE_ACTIVE_INTERVAL_MS
        : ADAPTIVE_IDLE_INTERVAL_MS
    )
  }

  const schedule = (delay: number) => {
    if (stopped || isHidden()) return
    clearTimer()
    timer = setTimeout(tick, delay)
  }

  const wake = () => {
    if (fixedIntervalMs !== undefined || pollWhenHidden) return
    lastActivityAt = Date.now()
    if (stopped || running || isHidden()) return
    schedule(withPollJitter(ADAPTIVE_ACTIVE_INTERVAL_MS))
  }
  const pollNow = () => {
    if (fixedIntervalMs !== undefined || pollWhenHidden) return
    lastActivityAt = Date.now()
    if (stopped || running || isHidden()) return
    clearTimer()
    void tick()
  }
  const runNow = (kind: 'full' | 'active') => {
    if (fixedIntervalMs !== undefined || pollWhenHidden) return
    lastActivityAt = Date.now()
    if (stopped || isHidden()) return
    immediateKind = kind
    if (running) return
    clearTimer()
    void tick()
  }
  wakeActiveLoop = wake
  pollNowActiveLoop = pollNow
  requestImmediatePoll = runNow

  const tick = async () => {
    if (stopped || running) return
    if (isHidden()) {
      clearTimer()
      return
    }
    const requested = immediateKind
    immediateKind = null
    running = true
    try {
      let handled = 0
      if (fixedIntervalMs !== undefined) {
        handled = await pollAll()
      } else {
        const activeId = activeConversationId
        const now = Date.now()
        const fullDue =
          !activeId ||
          requested === 'full' ||
          lastFullPollAt === 0 ||
          now - lastFullPollAt >= ADAPTIVE_IDLE_INTERVAL_MS
        if (fullDue) {
          handled = await pollAll()
          lastFullPollAt = now
        } else {
          handled = await pollActive(activeId)
        }
      }
      if (typeof handled === 'number' && handled > 0) lastActivityAt = Date.now()
    } catch (error) {
      logger.warn('[Mailbox] Poll failed:', error)
    } finally {
      running = false
      schedule(immediateKind ? 0 : nextDelay())
    }
  }

  const onVisibilityChange = () => {
    if (stopped || pollWhenHidden || fixedIntervalMs !== undefined) return
    if (typeof document === 'undefined') return
    if (document.visibilityState === 'hidden') {
      clearTimer()
      return
    }
    lastActivityAt = Date.now()
    if (!running) {
      clearTimer()
      void tick()
    }
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange)
  }
  schedule(INITIAL_POLL_DELAY_MS)

  return () => {
    stopped = true
    clearTimer()
    if (wakeActiveLoop === wake) wakeActiveLoop = undefined
    if (pollNowActiveLoop === pollNow) pollNowActiveLoop = undefined
    if (requestImmediatePoll === runNow) requestImmediatePoll = undefined
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }
}
