// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import type { UserId, ConversationId, MessageSendPayload } from '@nyx/shared'
import { asUserId, asConversationId, asMessageId, getParticipantUserId } from '@nyx/shared'
import { createWithEqualityFn } from 'zustand/traditional'
const uuidv4 = () => crypto.randomUUID()
import { authFetch } from '@lib/api'
import { fetchConversationMetadata } from '@lib/conversationAuth'
import { transportClient, emitGroupKeyDistribution } from '@lib/transportClient'
import { applyMaximumSendDelay } from '@lib/sendTiming'
import { sendDeliveryReceipts } from '@lib/deliveryReceipts'
import { captureAndLog } from '@utils/feedback'
import { apiErrorTranslator, formatApiErrorCode } from '@lib/apiErrorText'
import { reportSandboxLimit } from '@lib/sandboxLimitNotice'
import {
  encryptMessage,
  ensureGroupSession,
  getPseudonymMap,
  resolvePseudonymToUserId
} from '@utils/crypto'
import toast from 'react-hot-toast'
import { useAuthStore } from './auth'
import type { RawServerMessage } from './conversation'
import type { User, Message, MessageReceipt, Participant } from '@nyx/shared'
import { useConversationStore } from './conversation'
import { addToQueue, getQueueItems, removeFromQueue, updateQueueAttempt } from '@lib/offlineQueueDb'
import { shadowVault } from '../lib/shadowVaultDb'
import { useProfileStore, type DecryptedProfile } from './profile'
import {
  decryptMessageObject,
  evaluateControlMessage,
  createRepliedToForStoryReply
} from '../lib/messagePipeline'
import { resolveVerifiedStoryReply } from '@lib/storyReply'
export { decryptMessageObject } from '../lib/messagePipeline'
import { isPlainObject } from '@utils/typeGuards'
import { generateTempId as generateTempIdSafe } from '@utils/tempId'
import { compareMessagesByOrder } from '@utils/messageOrder'
import {
  parseReaction,
  parseEdit,
  parseSilent,
  processMessagesAndReactions
} from '@lib/messageParsing'
import {
  applyPollTerminate,
  applyPollVote,
  createPollState,
  parsePollCreatePayload,
  parsePollTerminatePayload,
  parsePollVotePayload
} from '@lib/polls'
import { coverTargetAllowed } from '@lib/coverTraffic'
import { parseLinkPreviewPayload } from '@lib/linkPreview'
import {
  isViewOnceExpired,
  isValidIncomingViewOnce,
  redactViewOnceQuote,
  viewOnceErasedFields,
  viewOnceSenderErasedFields
} from '@lib/viewOnce'
import {
  canSenderPinMessages,
  isEphemeralReceipts,
  scheduleEphemeralReceipt,
  RECEIPT_JITTER_MAX_MS
} from '@lib/groupPseudonyms'
import { usePinnedMessagesStore } from './pinnedMessages'
import {
  buildPinMessagePayload,
  buildUnpinMessagePayload,
  findActivePin,
  isValidPinDurationSeconds,
  parsePinMessagePayload,
  parseUnpinMessagePayload,
  pinExpiresAt
} from '@lib/pinnedMessages'
import i18n from '../i18n'
import { enqueueConversationJob, hasPendingConversationJobs } from '@lib/conversationQueue'
import { createLogger } from '@lib/logger'
import { markPerf, measurePerf } from '@lib/perfMarks'

const logger = createLogger('MessageStore')

export interface SendMessageOptions {
  /** Internal control payload (timer, unsend, reaction, sync): no bubble, no toast, no preview. */
  control?: boolean
  /** Whisper: visible normal message whose recipient gets no notification. */
  whisper?: boolean
}

export function stableMessageId(conversationId: string, tempId: number): string {
  const input = `${conversationId}:${tempId}`
  let state = 0x811c9dc5
  const bytes = new Uint8Array(16)
  for (let i = 0; i < bytes.length; i += 1) {
    for (const char of input) {
      state = Math.imul(state ^ char.charCodeAt(0), 0x01000193) >>> 0
    }
    state = (state + Math.imul(i + 1, 0x9e3779b9)) >>> 0
    bytes[i] = state & 0xff
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

async function sendConversationMessage(
  conversationId: string,
  payload: MessageSendPayload,
  callback: (
    err: unknown,
    res: {
      ok: boolean
      msg?: RawServerMessage
      error?: string
      held?: boolean
      degraded?: boolean
      missingRecipients?: string[]
    }
  ) => void
): Promise<void> {
  try {
    const { sendSealedMessage } = await import('@lib/mailboxDelivery')
    // Retries keep the same id/idempotency key so the mailbox never stores a duplicate.
    const id = stableMessageId(conversationId, payload.tempId)
    const createdAt = new Date().toISOString()
    const result = await sendSealedMessage(conversationId, {
      id,
      content: payload.content,
      sessionId: payload.sessionId ?? null,
      expiresAt: payload.expiresAt ?? null,
      repliedToId: payload.repliedToId,
      isViewOnce: payload.isViewOnce,
      silent: payload.silent,
      deleteSecret: payload.deleteSecret,
      idempotencyKey: `${conversationId}:${payload.tempId}`
    })
    markPerf('send:relay-accepted')
    measurePerf('flow:send-relay', 'send:start', 'send:relay-accepted')
    const senderId = useAuthStore.getState().user?.id ?? ''
    const missingRecipients = result?.missingRecipients ?? []
    callback(null, {
      ok: true,
      degraded: missingRecipients.length > 0,
      missingRecipients,
      msg: {
        id,
        tempId: payload.tempId,
        type: 'USER',
        conversationId,
        senderId,
        content: payload.content,
        sessionId: payload.sessionId ?? null,
        createdAt,
        ...(payload.repliedToId ? { repliedToId: payload.repliedToId } : {}),
        expiresAt: payload.expiresAt ?? null,
        isViewOnce: payload.isViewOnce === true
      } as RawServerMessage
    })
  } catch (error) {
    callback(null, {
      ok: false,
      error: error instanceof Error ? error.message : 'MAILBOX_SEND_FAILED'
    })
  }
}

let offlineQueueBusy = false
let offlineQueueRerunNeeded = false
let offlineQueueRetryTimer: ReturnType<typeof setTimeout> | undefined
const OFFLINE_QUEUE_MAX_AGE_MS = 24 * 60 * 60 * 1000
const OFFLINE_QUEUE_BASE_DELAY_MS = 2_000
const OFFLINE_QUEUE_MAX_DELAY_MS = 15 * 60 * 1000

function offlineQueueBackoffDelay(attempt: number): number {
  const base = Math.min(
    OFFLINE_QUEUE_MAX_DELAY_MS,
    OFFLINE_QUEUE_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1)
  )
  return Math.round(base * (0.75 + Math.random() * 0.5))
}

function scheduleOfflineQueueRetry(at: number): void {
  if (offlineQueueRetryTimer) {
    clearTimeout(offlineQueueRetryTimer)
    offlineQueueRetryTimer = undefined
  }
  if (!Number.isFinite(at)) return
  const delay = Math.max(1_000, at - Date.now())
  offlineQueueRetryTimer = setTimeout(() => {
    offlineQueueRetryTimer = undefined
    useMessageStore.getState().processOfflineQueue().catch(captureAndLog)
  }, delay)
}

function clearOfflineQueueRetryTimer(): void {
  if (offlineQueueRetryTimer) {
    clearTimeout(offlineQueueRetryTimer)
    offlineQueueRetryTimer = undefined
  }
}
function enrichMessagesWithSenderProfile(conversationId: string, messages: Message[]): Message[] {
  const conv = useConversationStore.getState().conversations.find((c) => c.id === conversationId)
  if (!conv) return messages
  const pseudoMap = getPseudonymMap(conversationId)
  const resolveSender = (senderId: string): string =>
    pseudoMap && pseudoMap[senderId] ? pseudoMap[senderId] : senderId
  const participantsMap = new Map(conv.participants.map((p) => [getParticipantUserId(p), p]))
  const cachedProfiles = useProfileStore.getState().profiles
  const profilesByUser = new Map<string, DecryptedProfile>()
  for (const [key, profile] of Object.entries(cachedProfiles)) {
    const idPart =
      key.length > 33 && key[key.length - 33] === '_' ? key.slice(0, key.length - 33) : key
    if (!profilesByUser.has(idPart)) profilesByUser.set(idPart, profile)
  }

  return messages.map((m) => {
    const resolvedUserId = resolveSender(m.senderId)
    const pInfo = participantsMap.get(resolvedUserId)
    const globalProfile = profilesByUser.get(resolvedUserId) ?? null

    const resolvedName = globalProfile?.name || pInfo?.name
    const resolvedUsername = globalProfile?.username || pInfo?.username
    const resolvedAvatar = globalProfile?.avatarUrl || pInfo?.avatarUrl
    const encryptedProfile = pInfo?.encryptedProfile || m.sender?.encryptedProfile

    if (resolvedName && resolvedName !== 'Unknown' && resolvedName !== 'Encrypted User') {
      return {
        ...m,
        sender: {
          id: asUserId(resolvedUserId),
          name: resolvedName,
          username: resolvedUsername,
          avatarUrl: resolvedAvatar,
          encryptedProfile
        }
      }
    }

    if (encryptedProfile && !m.sender?.encryptedProfile) {
      return {
        ...m,
        sender: {
          ...(m.sender || { id: asUserId(resolvedUserId) }),
          encryptedProfile
        }
      }
    }

    return m
  })
}

function isOwnSenderId(conversationId: string, senderId: unknown): boolean {
  const me = useAuthStore.getState().user?.id
  const raw = String(senderId ?? '')
  if (!me || !raw) return false
  if (raw === String(me)) return true
  return resolvePseudonymToUserId(conversationId, raw) === String(me)
}

async function cleanupViewOnceLocalMedia(message: Message): Promise<void> {
  const fileKey = message.fileKey
  if (fileKey) {
    const [{ deleteCachedBlobUrl }, { removeEncryptedFromOPFS }] = await Promise.all([
      import('@utils/blobCache'),
      import('@lib/opfsStorage')
    ])
    deleteCachedBlobUrl(fileKey)
    await removeEncryptedFromOPFS(fileKey)
  }
  if (message.fileUrl?.startsWith('blob:')) {
    try {
      URL.revokeObjectURL(message.fileUrl)
    } catch {}
  }
}

async function deleteViewOnceRemoteUpload(message: Message): Promise<void> {
  if (!isOwnSenderId(message.conversationId, message.senderId)) return
  if (message.conversationId.startsWith('burner_')) return
  const url = message.fileUrl
  const keyToken = message.fileKeyToken
  if (!url || !keyToken || url.startsWith('blob:')) return
  let key: string | undefined
  try {
    key = new URL(url).pathname.substring(1) || undefined
  } catch {
    return
  }
  if (!key) return
  try {
    await authFetch('/api/uploads/delete', {
      method: 'POST',
      body: JSON.stringify({ key, keyToken })
    })
  } catch (error) {
    logger.warn('View-once R2 delete failed:', error)
  }
}

function reconstructDirectParticipants(conversationId: string, messages: Message[]): void {
  const currentUser = useAuthStore.getState().user
  if (!currentUser || messages.length === 0) return

  const firstMsgWithSender = messages.find((m) => m.senderId && m.senderId !== currentUser.id)
  if (!firstMsgWithSender) return

  const conv = useConversationStore.getState().conversations.find((c) => c.id === conversationId)
  if (!conv || conv.isGroup || conv.participants.length > 0) return

  const cachedProfiles = useProfileStore.getState().profiles
  const profileKey = Object.keys(cachedProfiles).find((k) =>
    k.startsWith(firstMsgWithSender.senderId)
  )
  const peerProfile = profileKey ? cachedProfiles[profileKey] : null
  const peerEncryptedProfile = firstMsgWithSender.sender?.encryptedProfile

  useConversationStore.getState().addOrUpdateConversation({
    ...conv,
    participants: [
      { id: currentUser.id, role: 'MEMBER' as const },
      {
        id: firstMsgWithSender.senderId,
        name: peerProfile?.name || '',
        encryptedProfile: peerEncryptedProfile,
        role: 'MEMBER' as const
      }
    ]
  })
}

export type VaultPersistFailure = {
  conversationId: string
  messageIds: string[]
  errorMessage: string
  failedAt: number
  attempts: number
}

type State = {
  vaultPersistFailures: Record<string, VaultPersistFailure>
  messages: Record<string, Message[]>
  pendingDecryptions: Message[]
  isFetchingMore: Record<string, boolean>
  hasMore: Record<string, boolean>
  serverHasMore: Record<string, boolean>
  hasLoadedHistory: Record<string, boolean>
  messageRequests: Record<string, 'PENDING' | 'ACCEPTED' | 'DECLINED'>
  selectedMessageIds: string[]
}

type Actions = {
  sendReaction: (conversationId: string, messageId: string, emoji: string) => Promise<void>
  sendPollVote: (
    conversationId: string,
    messageId: string,
    optionIndexes: number[]
  ) => Promise<void>
  sendPollTerminate: (conversationId: string, messageId: string) => Promise<void>
  sendPinMessage: (
    conversationId: string,
    messageId: string,
    pinDurationSeconds: number | null
  ) => Promise<void>
  sendUnpinMessage: (conversationId: string, messageId: string) => Promise<void>
  loadMessagesForConversation: (id: string, options?: { refreshRequest?: boolean }) => Promise<void>
  loadPreviousMessages: (conversationId: string) => Promise<void>
  loadMessageContext: (messageId: string) => Promise<void>
  addOptimisticMessage: (conversationId: string, message: Message) => void
  addIncomingMessage: (conversationId: string, message: Message) => Promise<Message | null>
  doAddIncomingMessage: (conversationId: string, message: Message) => Promise<Message | null>
  replaceOptimisticMessage: (
    conversationId: string,
    tempId: number,
    newMessage: Partial<Message>
  ) => Promise<void>
  removeMessage: (conversationId: string, messageId: string) => void
  removeMessages: (conversationId: string, messageIds: string[]) => Promise<void>
  expireMessage: (conversationId: string, messageId: string) => void
  startReceivedTimers: (conversationId: string, messageIds: string[]) => void
  updateMessage: (conversationId: string, messageId: string, updates: Partial<Message>) => void
  markViewOnceOpenedByPeer: (conversationId: string, messageId: string) => Promise<boolean>
  openViewOnceMessage: (conversationId: string, messageId: string) => void
  expireViewOnceMessage: (conversationId: string, messageId: string) => void
  addLocalReaction: (
    conversationId: string,
    messageId: string,
    reaction: { id: string; emoji: string; userId: string; isMessage?: boolean }
  ) => void
  removeLocalReaction: (conversationId: string, messageId: string, reactionId: string) => void
  replaceOptimisticReaction: (
    conversationId: string,
    messageId: string,
    tempId: string,
    finalReaction: { id: string; emoji: string; userId: string; isMessage?: boolean }
  ) => void
  updateSenderDetails: (user: Partial<User>) => void
  applyReceivedReceipts: (
    conversationId: string,
    messageIds: string[],
    receipt: MessageReceipt
  ) => void
  markMessagesReadByMe: (conversationId: string, messageIds: string[]) => void
  clearMessagesForConversation: (conversationId: string, opts?: { preserveVault?: boolean }) => void
  retrySendMessage: (message: Message) => void
  addSystemMessage: (conversationId: string, content: string) => Promise<void>
  addTimerNotice: (conversationId: string, content: string) => Promise<void>
  addGroupSystemNotice: (
    conversationId: string,
    eventId: string,
    content: string,
    options?: { createdAt?: string }
  ) => Promise<void>
  reDecryptPendingMessages: (conversationId: string) => Promise<void>
  failPendingMessages: (conversationId: string, reason: string) => void
  processOfflineQueue: () => Promise<void>
  reset: () => void
  resolveMessageRequest: (conversationId: string, status: 'ACCEPTED' | 'DECLINED') => void
  refreshMessageRequest: (
    conversationId: string
  ) => Promise<'PENDING' | 'ACCEPTED' | 'DECLINED' | undefined>
  resendPendingMessages: () => void
  sendMessage: (
    conversationId: string,
    data: Partial<Message>,
    tempId?: number,
    options?: SendMessageOptions
  ) => Promise<void>
  sendCoverTraffic: (conversationId: string) => Promise<void>
  toggleMessageSelection: (id: string) => void
  clearMessageSelection: () => void
  clearVaultPersistFailure: (conversationId: string) => void
  repairSecureSession: (conversationId: string, isGroup: boolean, isAuto?: boolean) => Promise<void>
}

const generateTempId = () => generateTempIdSafe()

function persistReactionsToVault(message: Message): void {
  shadowVault.upsertMessages([message]).catch(captureAndLog)
}

const initialState: State = {
  vaultPersistFailures: {},
  messages: {},
  pendingDecryptions: [],
  isFetchingMore: {},
  hasMore: {},
  serverHasMore: {},
  hasLoadedHistory: {},
  messageRequests: {},
  selectedMessageIds: []
}

const pendingReceipts: Record<string, MessageReceipt> = {}

const RECEIPT_RANK: Record<MessageReceipt, number> = { DELIVERED: 1, READ: 2 }

// Receipts only move forward: DELIVERED after READ must not downgrade the check.
function higherReceipt(current: Message['receipt'], next: MessageReceipt): MessageReceipt {
  if (!current) return next
  return RECEIPT_RANK[next] > RECEIPT_RANK[current] ? next : current
}

export function applyReceiptToMessages(
  messages: Message[] | undefined,
  options: {
    conversationId: string
    messageIds: string[]
    receipt: MessageReceipt
    meId: string | undefined
    onlyMine: boolean
  }
): { messages: Message[]; changed: Message[] } | null {
  if (!messages || messages.length === 0 || options.messageIds.length === 0) return null
  const wanted = new Set(options.messageIds)
  const changed: Message[] = []
  const next = messages.map((message) => {
    if (!wanted.has(message.id)) return message
    if (options.onlyMine) {
      const mine =
        !!options.meId &&
        (message.senderId === options.meId ||
          resolvePseudonymToUserId(options.conversationId, message.senderId) === options.meId)
      if (!mine) return message
    }
    const receipt = higherReceipt(message.receipt, options.receipt)
    if (receipt === message.receipt) return message
    const updated = { ...message, receipt }
    changed.push(updated)
    return updated
  })
  return changed.length > 0 ? { messages: next, changed } : null
}

function persistReceiptRows(changed: Message[]): void {
  if (changed.length === 0) return
  import('@lib/shadowVaultDb')
    .then((module) => module.shadowVault.upsertMessages(changed))
    .catch(captureAndLog)
}

const INCOMING_BATCH_FLUSH_MS = 20
const INCOMING_BATCH_COALESCE_MS = 8
const INCOMING_BATCH_MAX = 30

function isFailedDecryptMessage(message: Message): boolean {
  if (message.error) return true
  const content = message.content
  if (typeof content !== 'string') return false
  return (
    content === 'waiting_for_key' ||
    content === '[Message too old to decrypt]' ||
    content.startsWith('[') ||
    content.includes('Failed to decrypt message')
  )
}

interface PendingIncomingBatch {
  messages: Message[]
  timer: ReturnType<typeof setTimeout>
  startedAt: number
}

const pendingIncomingBatches = new Map<string, PendingIncomingBatch>()
const INCOMING_VAULT_RETRY_DELAYS_MS = [250, 1_000, 5_000]
const VAULT_RECOVERY_BASE_DELAY_MS = 1_000
const VAULT_RECOVERY_MAX_DELAY_MS = 60_000
const pendingVaultRetries = new Map<string, Set<ReturnType<typeof setTimeout>>>()
let vaultRecoveryTimer: ReturnType<typeof setTimeout> | undefined
let vaultRecoveryAttempt = 0
let vaultRecoveryInFlight: Promise<void> | null = null

function clearVaultRecoveryTimer(): void {
  if (vaultRecoveryTimer) {
    clearTimeout(vaultRecoveryTimer)
    vaultRecoveryTimer = undefined
  }
  vaultRecoveryAttempt = 0
}

function scheduleVaultRecoveryRetry(): void {
  if (vaultRecoveryTimer) return
  const delay = Math.min(
    VAULT_RECOVERY_MAX_DELAY_MS,
    VAULT_RECOVERY_BASE_DELAY_MS * 2 ** vaultRecoveryAttempt
  )
  vaultRecoveryAttempt += 1
  vaultRecoveryTimer = setTimeout(() => {
    vaultRecoveryTimer = undefined
    void recoverPendingVaultBatches().catch(captureAndLog)
  }, delay)
}

function clearVaultRetries(conversationId: string): void {
  const timers = pendingVaultRetries.get(conversationId)
  if (!timers) return
  for (const timer of timers) clearTimeout(timer)
  pendingVaultRetries.delete(conversationId)
}

function recordVaultPersistFailure(
  conversationId: string,
  batch: Message[],
  error: unknown,
  attempts: number
): void {
  const messageIds = batch.map((message) => String(message.id))
  useMessageStore.setState((state) => {
    const existing = state.vaultPersistFailures[conversationId]
    const mergedIds = Array.from(new Set([...(existing?.messageIds ?? []), ...messageIds]))
    return {
      vaultPersistFailures: {
        ...state.vaultPersistFailures,
        [conversationId]: {
          conversationId,
          messageIds: mergedIds,
          errorMessage: error instanceof Error ? error.message : String(error),
          failedAt: Date.now(),
          attempts
        }
      }
    }
  })
}

function persistIncomingBatch(
  conversationId: string,
  batch: Message[],
  attempt = 0,
  pendingId?: string
): void {
  void shadowVault.upsertMessages(batch).then(
    () => {
      if (pendingId) {
        void shadowVault.deletePendingVaultBatch(pendingId).catch(captureAndLog)
      }
    },
    async (error) => {
      let id = pendingId
      if (!id) {
        id = await shadowVault.savePendingVaultBatch(conversationId, batch).catch((saveError) => {
          captureAndLog(saveError)
          return undefined
        })
      }
      const delay = INCOMING_VAULT_RETRY_DELAYS_MS[attempt]
      if (delay === undefined) {
        logger.error(`[Vault] Failed to persist incoming batch for ${conversationId}:`, error)
        captureAndLog(error)
        recordVaultPersistFailure(
          conversationId,
          batch,
          error,
          INCOMING_VAULT_RETRY_DELAYS_MS.length + 1
        )
        if (id) scheduleVaultRecoveryRetry()
        return
      }
      const timer = setTimeout(() => {
        const timers = pendingVaultRetries.get(conversationId)
        if (timers) {
          timers.delete(timer)
          if (timers.size === 0) pendingVaultRetries.delete(conversationId)
        }
        persistIncomingBatch(conversationId, batch, attempt + 1, id)
      }, delay)
      const timers = pendingVaultRetries.get(conversationId) ?? new Set()
      timers.add(timer)
      pendingVaultRetries.set(conversationId, timers)
    }
  )
}

function flushIncomingBatch(conversationId: string): void {
  const pending = pendingIncomingBatches.get(conversationId)
  if (!pending) return
  pendingIncomingBatches.delete(conversationId)
  clearTimeout(pending.timer)

  const existingById = new Map(
    (useMessageStore.getState().messages[conversationId] ?? []).map((m) => [String(m.id), m])
  )
  const batchById = new Map<string, Message>()
  for (const message of pending.messages) {
    const id = String(message.id)
    const existing = existingById.get(id)
    if (existing && !isFailedDecryptMessage(existing)) continue
    batchById.set(id, message)
  }
  const batch = Array.from(batchById.values())
  if (batch.length === 0) return

  persistIncomingBatch(conversationId, batch)
  useMessageStore.setState((state) => {
    const currentMessages = state.messages[conversationId] || []
    const byId = new Map(currentMessages.map((m) => [String(m.id), m]))
    let changed = false
    for (const message of batch) {
      const id = String(message.id)
      const existing = byId.get(id)
      if (existing && !isFailedDecryptMessage(existing)) continue
      byId.set(id, message)
      changed = true
    }
    if (!changed) return state
    return { messages: { ...state.messages, [conversationId]: Array.from(byId.values()) } }
  })

  if (batch.length > 0) {
    useConversationStore.getState().updateConversationLastMessages(conversationId, batch)
  }
}

function scheduleIncomingBatchFlush(conversationId: string): void {
  const pending = pendingIncomingBatches.get(conversationId)
  if (!pending) return
  const now = Date.now()
  const deadline = Math.min(
    pending.startedAt + INCOMING_BATCH_FLUSH_MS,
    now + INCOMING_BATCH_COALESCE_MS
  )
  clearTimeout(pending.timer)
  pending.timer = setTimeout(() => flushIncomingBatch(conversationId), Math.max(0, deadline - now))
}

function bufferIncomingMessage(conversationId: string, message: Message): void {
  const pending = pendingIncomingBatches.get(conversationId)
  if (pending) {
    pending.messages.push(message)
    if (pending.messages.length >= INCOMING_BATCH_MAX) flushIncomingBatch(conversationId)
    return
  }
  const startedAt = Date.now()
  const timer = setTimeout(() => flushIncomingBatch(conversationId), INCOMING_BATCH_FLUSH_MS)
  pendingIncomingBatches.set(conversationId, { messages: [message], timer, startedAt })
}

export function flushAllIncomingBatches(): void {
  for (const conversationId of Array.from(pendingIncomingBatches.keys())) {
    flushIncomingBatch(conversationId)
  }
}

function discardIncomingBatch(conversationId: string): void {
  const pending = pendingIncomingBatches.get(conversationId)
  if (pending) {
    clearTimeout(pending.timer)
    pendingIncomingBatches.delete(conversationId)
  }
  clearVaultRetries(conversationId)
}

function cancelIncomingBatches(): void {
  for (const pending of pendingIncomingBatches.values()) {
    clearTimeout(pending.timer)
  }
  pendingIncomingBatches.clear()
  for (const timers of pendingVaultRetries.values()) {
    for (const timer of timers) clearTimeout(timer)
  }
  pendingVaultRetries.clear()
  clearVaultRecoveryTimer()
}

async function runPendingVaultRecovery(): Promise<void> {
  let batches: Array<{ id: string; conversationId: string; messages: Message[] }>
  try {
    batches = await shadowVault.listPendingVaultBatches()
  } catch (error) {
    captureAndLog(error)
    scheduleVaultRecoveryRetry()
    return
  }
  const failedConversations = new Set<string>()
  const succeededConversations = new Set<string>()
  for (const batch of batches) {
    try {
      await shadowVault.upsertMessages(batch.messages)
    } catch (error) {
      failedConversations.add(batch.conversationId)
      captureAndLog(error)
      const previous = useMessageStore.getState().vaultPersistFailures[batch.conversationId]
      recordVaultPersistFailure(
        batch.conversationId,
        batch.messages,
        error,
        (previous?.attempts ?? 0) + 1
      )
      continue
    }
    try {
      await shadowVault.deletePendingVaultBatch(batch.id)
      succeededConversations.add(batch.conversationId)
    } catch (error) {
      failedConversations.add(batch.conversationId)
      captureAndLog(error)
    }
  }
  for (const conversationId of succeededConversations) {
    if (!failedConversations.has(conversationId)) {
      useMessageStore.getState().clearVaultPersistFailure(conversationId)
    }
  }
  if (failedConversations.size > 0) {
    scheduleVaultRecoveryRetry()
  } else {
    clearVaultRecoveryTimer()
  }
}

export function recoverPendingVaultBatches(): Promise<void> {
  if (vaultRecoveryInFlight) return vaultRecoveryInFlight
  if (vaultRecoveryTimer) {
    clearTimeout(vaultRecoveryTimer)
    vaultRecoveryTimer = undefined
  }
  vaultRecoveryInFlight = (async () => {
    try {
      await runPendingVaultRecovery()
    } finally {
      vaultRecoveryInFlight = null
    }
  })()
  return vaultRecoveryInFlight
}

export const useMessageStore = createWithEqualityFn<State & Actions>((set, get) => ({
  ...initialState,

  resolveMessageRequest: (conversationId, status) => {
    set((state) => ({
      messageRequests: { ...state.messageRequests, [conversationId]: status }
    }))
  },

  refreshMessageRequest: async (conversationId) => {
    try {
      const response = await authFetch<{ status?: unknown }>(
        `/api/conversations/${encodeURIComponent(conversationId)}/message-request`
      )
      const status = response?.status
      if (status === 'PENDING' || status === 'ACCEPTED' || status === 'DECLINED') {
        set((state) => ({
          messageRequests: { ...state.messageRequests, [conversationId]: status }
        }))
        return status
      }
    } catch {
      // Network errors leave the cached state untouched.
    }
    return get().messageRequests[conversationId]
  },

  reset: () => {
    flushAllIncomingBatches()
    cancelIncomingBatches()
    clearOfflineQueueRetryTimer()
    set(initialState)
  },

  toggleMessageSelection: (id) =>
    set((state) => ({
      selectedMessageIds: state.selectedMessageIds.includes(id)
        ? state.selectedMessageIds.filter((x) => x !== id)
        : [...state.selectedMessageIds, id]
    })),

  clearMessageSelection: () => set({ selectedMessageIds: [] }),

  clearVaultPersistFailure: (conversationId) =>
    set((state) => {
      if (!state.vaultPersistFailures[conversationId]) return state
      const next = { ...state.vaultPersistFailures }
      delete next[conversationId]
      return { vaultPersistFailures: next }
    }),

  repairSecureSession: async (conversationId, isGroup, isAuto = false) => {
    try {
      const { forceRotateGroupSenderKey, rotateGroupKey } = await import('@utils/crypto')
      await forceRotateGroupSenderKey(conversationId)
      await rotateGroupKey(conversationId, 'periodic_rotation')

      if (!isAuto) {
        toast.success(
          i18n.t(
            'common:secure_session_state_reset_next_message_',
            'Secure session state reset. Next message will negotiate new keys.'
          )
        )
      }
    } catch (error) {
      logger.error('Failed to repair session:', error)
      if (!isAuto)
        toast.error(i18n.t('errors:failed_to_repair_session', 'Failed to repair session.'))
    }
  },

  removeMessages: async (conversationId, messageIds) => {
    flushIncomingBatch(conversationId)
    const currentMessages = get().messages[conversationId] || []
    const selectedMessages = currentMessages.filter((m) => messageIds.includes(m.id))

    const tombstones: Message[] = []
    for (const id of messageIds) {
      const existing = selectedMessages.find((m) => m.id === id)
      if (existing) {
        if (existing.isViewOnce) {
          void cleanupViewOnceLocalMedia(existing).catch(captureAndLog)
          void deleteViewOnceRemoteUpload(existing).catch(captureAndLog)
        }
        tombstones.push({ ...existing, content: null, fileUrl: undefined, isDeletedLocal: true })
      } else {
        tombstones.push({
          id,
          conversationId,
          isDeletedLocal: true,
          createdAt: new Date().toISOString(),
          senderId: 'unknown'
        } as Message)
      }
      import('@utils/crypto').then((m) => m.deleteMessageKeySecurely(id)).catch(captureAndLog)
    }
    shadowVault.upsertMessages(tombstones).catch(captureAndLog)
    void usePinnedMessagesStore
      .getState()
      .removeMessages(conversationId, messageIds)
      .catch(captureAndLog)

    set((state) => {
      const current = state.messages[conversationId] || []
      return {
        messages: {
          ...state.messages,
          [conversationId]: current.filter((m) => !messageIds.includes(m.id))
        },
        selectedMessageIds: []
      }
    })
  },

  sendReaction: async (conversationId: string, messageId: string, emoji: string) => {
    const { user } = useAuthStore.getState()
    if (!user) return

    const timestamp = Date.now()
    const tempReactionId = `temp_react_${timestamp}`
    const optimisticReaction = {
      id: tempReactionId,
      messageId,
      emoji,
      userId: user.id,
      createdAt: new Date().toISOString(),
      user: user,
      isMessage: true
    }
    get().addLocalReaction(conversationId, messageId, optimisticReaction)

    const metadata = {
      type: 'reaction',
      targetMessageId: messageId,
      emoji
    }

    await get().sendMessage(
      conversationId,
      {
        content: JSON.stringify(metadata)
      },
      timestamp
    )
  },

  sendPollVote: async (conversationId, messageId, optionIndexes) => {
    const { user } = useAuthStore.getState()
    if (!user) return
    const inMemory = get().messages[conversationId]?.find((m) => m.id === messageId)
    const target = inMemory ?? (await shadowVault.getMessage(messageId))
    if (!target?.poll) return
    const current = target.poll.votes.find((vote) => vote.userId === user.id)
    const voteCount = Math.max(Date.now(), (current?.voteCount ?? 0) + 1)
    const nextPoll = applyPollVote(target.poll, user.id, {
      userId: user.id,
      optionIndexes,
      voteCount
    })
    if (nextPoll === target.poll) return
    if (inMemory) {
      get().updateMessage(conversationId, messageId, { poll: nextPoll })
    } else {
      shadowVault.upsertMessages([{ ...target, poll: nextPoll }]).catch(captureAndLog)
    }
    await get().sendMessage(
      conversationId,
      {
        content: JSON.stringify({
          type: 'poll_vote',
          targetMessageId: messageId,
          optionIndexes,
          voteCount
        })
      },
      undefined,
      { control: true }
    )
  },

  sendPollTerminate: async (conversationId, messageId) => {
    const { user } = useAuthStore.getState()
    if (!user) return
    const inMemory = get().messages[conversationId]?.find((m) => m.id === messageId)
    const target = inMemory ?? (await shadowVault.getMessage(messageId))
    if (!target?.poll) return
    const nextPoll = applyPollTerminate(target.poll, user.id)
    if (nextPoll === target.poll) return
    if (inMemory) {
      get().updateMessage(conversationId, messageId, { poll: nextPoll })
    } else {
      shadowVault.upsertMessages([{ ...target, poll: nextPoll }]).catch(captureAndLog)
    }
    await get().sendMessage(
      conversationId,
      {
        content: JSON.stringify({ type: 'poll_terminate', targetMessageId: messageId })
      },
      undefined,
      { control: true }
    )
  },

  sendPinMessage: async (conversationId, messageId, pinDurationSeconds) => {
    const { user } = useAuthStore.getState()
    if (!user) return
    if (conversationId.startsWith('burner_')) return
    if (!isValidPinDurationSeconds(pinDurationSeconds)) return
    if (!canSenderPinMessages(conversationId, user.id)) return
    const inMemory = get().messages[conversationId]?.find((m) => m.id === messageId)
    const target = inMemory ?? (await shadowVault.getMessage(messageId))
    if (!target || target.isDeletedLocal || target.deletedAt) return

    const pinnedAt = Date.now()
    await usePinnedMessagesStore.getState().applyPin(conversationId, {
      messageId,
      pinnedAt,
      expiresAt: pinExpiresAt(pinnedAt, pinDurationSeconds),
      pinnedBy: String(user.id)
    })
    await get().sendMessage(
      conversationId,
      { content: buildPinMessagePayload(messageId, pinnedAt, pinDurationSeconds) },
      undefined,
      { control: true }
    )
  },

  sendUnpinMessage: async (conversationId, messageId) => {
    const { user } = useAuthStore.getState()
    if (!user) return
    if (conversationId.startsWith('burner_')) return
    if (!canSenderPinMessages(conversationId, user.id)) return
    const entries = usePinnedMessagesStore.getState().byConversation[conversationId]
    if (!findActivePin(entries, messageId)) return
    await usePinnedMessagesStore.getState().unpin(conversationId, messageId)
    await get().sendMessage(
      conversationId,
      { content: buildUnpinMessagePayload(messageId) },
      undefined,
      { control: true }
    )
  },

  sendCoverTraffic: async (conversationId) => {
    const conv = useConversationStore.getState().conversations.find((c) => c.id === conversationId)
    if (
      !coverTargetAllowed({
        conversationId: String(conversationId),
        isGroup: conv?.isGroup === true,
        hasHistory: Boolean(conv?.lastMessage)
      })
    )
      return
    try {
      const { sendSealedCover } = await import('@lib/mailboxDelivery')
      await sendSealedCover(String(conversationId))
    } catch (e) {
      logger.debug('[T4] Cover send failed (ignored):', e)
    }
  },

  sendMessage: async (conversationId, data, tempId?: number, options: SendMessageOptions = {}) => {
    const isControl = options.control === true
    const isWhisper = options.whisper === true
    const requestedLinkPreview = parseLinkPreviewPayload(
      data.linkPreview,
      typeof data.content === 'string' ? data.content : ''
    )
    const { user, hasRestoredKeys } = useAuthStore.getState()
    if (!user) return

    if (conversationId.startsWith('burner_')) {
      const actualTempId = tempId !== undefined ? tempId : generateTempId()

      const { useBurnerStore } = await import('./burner')
      const burnerState = useBurnerStore.getState()
      const session = burnerState.activeSessions[conversationId]
      const state = session?.drState

      if (!state) {
        toast.error(i18n.t('errors:waiting_for_guest'))
        return
      }

      let lastMsgPreview = data.content
      try {
        if (lastMsgPreview?.startsWith('{') && lastMsgPreview.includes('"type":"file"')) {
          lastMsgPreview = '📎 Sent a file'
        }
      } catch {}

      const burnerPollPayload = parsePollCreatePayload(
        typeof data.content === 'string' ? data.content : undefined
      )
      const msg: Message = {
        id: asMessageId(`temp_${actualTempId}`),
        tempId: actualTempId,
        optimistic: true,
        content: data.content,
        senderId: asUserId(user.id),
        sender: user,
        createdAt: new Date().toISOString(),
        conversationId: asConversationId(conversationId),
        status: 'SENDING' as const,
        isSilent: isWhisper || undefined,
        reactions: [],
        ...(burnerPollPayload ? { poll: createPollState(burnerPollPayload, String(user.id)) } : {})
      }

      if (!isControl) {
        if (burnerPollPayload) lastMsgPreview = `📊 ${burnerPollPayload.question}`
        get().addOptimisticMessage(conversationId, msg)
        const { useConversationStore } = await import('./conversation')
        useConversationStore.getState().updateConversationLastMessage(conversationId, {
          ...msg,
          content: lastMsgPreview,
          fileType: data.fileType,
          fileName: data.fileName
        })
      }

      try {
        const { worker_burner_dr_encrypt } = await import('../lib/crypto-worker-proxy')
        const {
          state: newState,
          header,
          ciphertext
        } = await worker_burner_dr_encrypt({
          state,
          plaintext: data.content || ''
        })
        useBurnerStore.setState((s) => ({
          activeSessions: {
            ...s.activeSessions,
            [conversationId]: { ...session, drState: newState }
          }
        }))

        const { getSodiumLib } = await import('../utils/crypto')
        const sodium = await getSodiumLib()
        const ciphertextB64 = sodium.to_base64(
          ciphertext,
          sodium.base64_variants.URLSAFE_NO_PADDING
        )
        const payload = { header, ciphertext: ciphertextB64 }

        transportClient.sendEvent('burner:reply', {
          roomId: conversationId,
          ciphertext: JSON.stringify(payload)
        })

        get().updateMessage(conversationId, `temp_${actualTempId}`, { status: 'SENT' })
      } catch (e) {
        logger.error('Burner encrypt failed:', e)
        toast.error(i18n.t('errors:failed_to_send_burner_message'))
        get().updateMessage(conversationId, `temp_${actualTempId}`, { error: true })
      }
      return
    }

    if (!hasRestoredKeys) {
      toast.error(
        i18n.t(
          'errors:you_must_restore_your_keys_from_your_rec',
          'You must restore your keys from your recovery phrase before you can send messages.'
        )
      )
      return
    }

    let conversation = useConversationStore
      .getState()
      .conversations.find((c) => c.id === conversationId)
    if (!conversation) {
      toast.error(i18n.t('errors:conversation_not_found', 'Conversation not found.'))
      return
    }

    if (
      conversation.isGroup &&
      (!conversation.participants || conversation.participants.length === 0)
    ) {
      const { getCachedGroupParticipants } = await import('@lib/keychainDb')
      const cachedUserIds = await getCachedGroupParticipants(conversationId)
      if (cachedUserIds && cachedUserIds.length > 0) {
        const currentUser = useAuthStore.getState().user
        const reconstructedParticipants = cachedUserIds.map((id) => ({
          id,
          name: id === currentUser?.id ? currentUser.name || '' : '',
          role: 'MEMBER' as const
        })) as Participant[]
        await useConversationStore
          .getState()
          .updateConversation(conversationId, { participants: reconstructedParticipants })
        conversation = useConversationStore
          .getState()
          .conversations.find((c) => c.id === conversationId)
      } else {
        try {
          const serverConv: any = await fetchConversationMetadata(conversationId)
          if (serverConv?.encryptedMetadata) {
            await useConversationStore.getState().updateConversation(conversationId, {
              encryptedMetadata: serverConv.encryptedMetadata
            })
            conversation = useConversationStore
              .getState()
              .conversations.find((c) => c.id === conversationId)
          }
        } catch (e) {
          logger.warn(
            `[OpaqueMailbox] Failed to fetch conversation ${conversationId} from server`,
            e
          )
        }
      }
    }

    if (!conversation) {
      toast.error(i18n.t('errors:conversation_not_found', 'Conversation not found.'))
      return
    }
    const forceRotate = conversation.requiresKeyRotation === true

    if (conversation.isGroup) {
      try {
        const distributionKeys = await ensureGroupSession(
          conversationId,
          conversation.participants,
          forceRotate
        )
        if (distributionKeys && distributionKeys.length > 0) {
          await emitGroupKeyDistribution(
            conversationId,
            distributionKeys as { userId: string; key: string }[]
          )
          if (forceRotate) {
            useConversationStore.getState().markKeyRotationNeeded(conversationId, false)
          }
          await new Promise((r) => setTimeout(r, 300))
        }
      } catch (e) {
        logger.error('Failed to ensure session', e)
        toast.error(
          i18n.t(
            'errors:failed_to_establish_secure_session',
            'Failed to establish secure session. Please try again.'
          )
        )
        return
      }
    }

    const actualTempId = tempId !== undefined ? tempId : generateTempId()
    const deleteSecret = uuidv4().replace(/-/g, '') + uuidv4().replace(/-/g, '')

    const isReactionPayload = !!parseReaction(data.content)
    const silentPayload = parseSilent(data.content)
    const isEditPayload = !!parseEdit(data.content)

    const isCallInit = silentPayload?.type === 'CALL_INIT'
    const isGhostSync = silentPayload?.type === 'GHOST_SYNC'
    const isUnsend = silentPayload?.type === 'UNSEND'
    const isReactionRemove = silentPayload?.type === 'reaction_remove'
    const isCover = silentPayload?.type === 'COVER'
    const isPollControl =
      silentPayload?.type === 'poll_vote' || silentPayload?.type === 'poll_terminate'
    const isPinControl =
      silentPayload?.type === 'pin_message' || silentPayload?.type === 'unpin_message'
    const isSystemKeyRequest =
      silentPayload?.type === 'SYSTEM_KEY_REQUEST' ||
      (typeof data.content === 'string' && data.content.includes('SYSTEM_KEY_REQUEST')) ||
      (typeof data.content === 'string' && data.content.includes('GROUP_KEY_DISTRIBUTION'))
    const isControlMessage =
      isControl ||
      isCallInit ||
      isGhostSync ||
      isUnsend ||
      isReactionRemove ||
      isEditPayload ||
      isReactionPayload ||
      isSystemKeyRequest ||
      isCover ||
      isPollControl ||
      isPinControl

    if (!isControlMessage && conversation.isGroup) {
      const { canUserSendMessages } = await import('@lib/groupPermissions')
      if (!canUserSendMessages(conversationId, String(user.id))) {
        toast.error(
          i18n.t(
            'errors:only_admins_can_send_messages',
            'Only admins can send messages in this group.'
          )
        )
        return
      }
    }

    if (!isCover && !conversationId.startsWith('burner_')) {
      import('@lib/coverTraffic')
        .then((m) => m.notifyRealSend(Date.now(), String(conversationId)))
        .catch(() => {})
    }

    if (!isControlMessage && !conversation.isGroup) {
      try {
        const { hasPendingIdentityChangeForConversation } = await import('@lib/peerIdentityTrust')
        if (await hasPendingIdentityChangeForConversation(conversationId)) {
          const blockedText = i18n.t(
            'errors:identity_changed_blocked',
            'This contact security key changed. Verify it in Contact Info before sending a message.'
          )
          toast.error(blockedText, { icon: '🛡️', duration: 8000 })

          get().updateMessage(conversationId, `temp_${actualTempId}`, {
            error: true,
            status: 'FAILED'
          } as Partial<Message>)
          return
        }
      } catch (e) {
        logger.warn('[Security] Failed to check the identity pin (gate skipped):', e)
      }
    }

    const timerSeconds =
      typeof data.expireTimer === 'number' &&
      Number.isFinite(data.expireTimer) &&
      data.expireTimer > 0
        ? Math.floor(data.expireTimer)
        : undefined
    const isAutoDeleteRequested = timerSeconds !== undefined

    if (!isControlMessage) {
      markPerf('send:start')
      const optimisticContent = data.content

      const optimisticSentAt = Date.now()
      const optimisticMessage: Message = {
        ...data,
        id: asMessageId(`temp_${actualTempId}`),
        tempId: actualTempId,
        optimistic: true,
        sender: user,
        senderId: asUserId(user.id),
        createdAt: new Date().toISOString(),
        sentAt: optimisticSentAt,
        conversationId: asConversationId(conversationId),
        reactions: [],
        autoDelete: isAutoDeleteRequested ? true : undefined,
        expireTimer: timerSeconds,
        expiresAt: timerSeconds
          ? new Date(optimisticSentAt + timerSeconds * 1000).toISOString()
          : undefined,
        status: 'SENDING',
        repliedTo: data.repliedTo,
        isSilent: isWhisper || undefined,
        linkPreview: requestedLinkPreview,
        deleteSecret
      }

      if (
        optimisticContent &&
        typeof optimisticContent === 'string' &&
        optimisticContent.startsWith('{') &&
        optimisticContent.includes('"type":"story_reply"')
      ) {
        try {
          const metadata = JSON.parse(optimisticContent) as {
            type?: string
            text?: string
            storyId?: string
            storyAuthorId?: string
          }
          if (metadata.type === 'story_reply') {
            optimisticMessage.content = metadata.text || 'Story reply'
            const verified = await resolveVerifiedStoryReply({
              storyId: metadata.storyId,
              storyAuthorId: metadata.storyAuthorId,
              conversationId: String(conversationId)
            })
            if (verified) {
              optimisticMessage.repliedTo = createRepliedToForStoryReply(
                conversationId,
                String(verified.senderId),
                verified.text,
                verified.hasMedia
              )
            }
          }
        } catch (e) {
          logger.error('Failed to parse story_reply metadata:', e)
        }
      } else {
        optimisticMessage.content = optimisticContent
      }

      const optimisticPollPayload = parsePollCreatePayload(
        typeof optimisticContent === 'string' ? optimisticContent : undefined
      )
      if (optimisticPollPayload) {
        optimisticMessage.poll = createPollState(optimisticPollPayload, String(user.id))
        optimisticMessage.preview = `📊 ${optimisticPollPayload.question}`
      } else if (optimisticMessage.content) {
        optimisticMessage.preview = optimisticMessage.content
      }

      get().addOptimisticMessage(conversationId, optimisticMessage)
      markPerf('send:optimistic')
      measurePerf('flow:send-optimistic', 'send:start', 'send:optimistic')

      let lastMsgPreview = optimisticMessage.content
      try {
        if (lastMsgPreview?.startsWith('{') && lastMsgPreview.includes('"type":"file"')) {
          lastMsgPreview = '📎 Sent a file'
        } else if (
          lastMsgPreview?.startsWith('{') &&
          lastMsgPreview.includes('"type":"story_reply"')
        ) {
          const meta = JSON.parse(lastMsgPreview) as { text?: string }
          lastMsgPreview = `Replying to story: ${meta.text}`
        } else if (optimisticPollPayload) {
          lastMsgPreview = `📊 ${optimisticPollPayload.question}`
        }
      } catch {}
      useConversationStore.getState().updateConversationLastMessage(conversationId, {
        ...optimisticMessage,
        content: lastMsgPreview,
        fileType: data.fileType,
        fileName: data.fileName
      })
    }

    await applyMaximumSendDelay(String(conversationId), { silent: isControlMessage })

    let sendWatchdog: ReturnType<typeof setTimeout> | undefined
    const clearSendWatchdog = () => {
      if (sendWatchdog) {
        clearTimeout(sendWatchdog)
        sendWatchdog = undefined
      }
    }

    try {
      let ciphertext = ''
      let mkToStore: Uint8Array | undefined
      let contentToEncrypt = data.content

      if (contentToEncrypt) {
        try {
          const profileKey = await import('@lib/keychainDb').then((m) => m.getProfileKey(user.id))
          let parsedObj: Record<string, unknown> | null = null
          if (contentToEncrypt.trim().startsWith('{')) {
            try {
              const _parsedObj = JSON.parse(contentToEncrypt)
              parsedObj = isPlainObject(_parsedObj) ? _parsedObj : null
            } catch {}
          }

          const myUser = useAuthStore.getState().user
          const myEncryptedProfile = myUser?.encryptedProfile
          const pendingBubble = get().messages[conversationId]?.find(
            (m) => String(m.tempId) === String(actualTempId)
          )
          const sentAt =
            typeof pendingBubble?.sentAt === 'number' ? pendingBubble.sentAt : Date.now()
          const isAutoDelete = isAutoDeleteRequested

          if (parsedObj && typeof parsedObj === 'object') {
            if (profileKey) parsedObj.profileKey = profileKey
            if (myEncryptedProfile) parsedObj.encryptedProfile = myEncryptedProfile
            parsedObj.sentAt = sentAt
            if (requestedLinkPreview) parsedObj.linkPreview = requestedLinkPreview
            if (isAutoDelete) parsedObj.autoDelete = true
            if (timerSeconds) parsedObj.expireTimer = timerSeconds
            if (isWhisper) parsedObj.silent = true
            contentToEncrypt = JSON.stringify(parsedObj)
          } else if (profileKey || isAutoDelete || isWhisper || requestedLinkPreview) {
            const obj: Record<string, unknown> = { text: contentToEncrypt, sentAt }
            if (profileKey) obj.profileKey = profileKey
            if (myEncryptedProfile) obj.encryptedProfile = myEncryptedProfile
            if (requestedLinkPreview) obj.linkPreview = requestedLinkPreview
            if (isAutoDelete) obj.autoDelete = true
            if (timerSeconds) obj.expireTimer = timerSeconds
            if (isWhisper) obj.silent = true
            contentToEncrypt = JSON.stringify(obj)
          }
        } catch (e) {
          logger.error('Failed to inject profile key', e)
        }

        const isStoryControl =
          silentPayload?.type === 'STORY_KEY' ||
          silentPayload?.type === 'STORY_DELETE' ||
          silentPayload?.type === 'STORY_VIEW' ||
          silentPayload?.type === 'STORY_REACTION'
        const isControlGroupMessage = conversation.isGroup && isControlMessage && !isStoryControl
        let savedSenderState: any = null
        if (isControlGroupMessage) {
          const { getGroupSenderState } = await import('@lib/keychainDb')
          savedSenderState = await getGroupSenderState(conversationId)
        }
        const result = await encryptMessage(
          contentToEncrypt,
          conversationId,
          !!conversation.isGroup,
          undefined,
          `temp_${actualTempId}`
        )
        if (isControlGroupMessage && savedSenderState) {
          const { saveGroupSenderState } = await import('@lib/keychainDb')
          await saveGroupSenderState(savedSenderState).catch((e) =>
            logger.warn('Failed to restore sender state after control msg', e)
          )
        }
        ciphertext = result.ciphertext

        if (result.mk) {
          mkToStore = result.mk
          await import('@utils/crypto').then(({ storeMessageKeySecurely }) =>
            storeMessageKeySecurely(`temp_${actualTempId}`, mkToStore!)
          )
        }
      }

      const payload = {
        ...data,
        content: ciphertext,
        silent: isWhisper || undefined,
        control: isControl || undefined,
        linkPreview: undefined,
        sessionId: undefined,
        fileKey: undefined,
        fileName: undefined,
        fileType: undefined,
        fileSize: undefined
      }

      const socket = transportClient
      const isConnected = socket?.connected

      if (!isConnected && !isReactionPayload) {
        const queueMsg = {
          ...payload,
          id: asMessageId(`temp_${actualTempId}`),
          tempId: actualTempId,
          conversationId: asConversationId(conversationId),
          senderId: asUserId(user.id),
          createdAt: new Date().toISOString()
        } as Message
        await addToQueue(conversationId, queueMsg, actualTempId)
        return
      }

      const sendPayload: MessageSendPayload = {
        conversationId: asConversationId(conversationId),
        content: payload.content || '',
        tempId: actualTempId,
        sessionId: payload.sessionId ?? undefined,
        expiresAt: payload.expiresAt ?? undefined,
        repliedToId: payload.repliedToId ?? undefined,
        isViewOnce: payload.isViewOnce ?? false,
        silent: isWhisper || undefined,
        deleteSecret
      }

      sendWatchdog = setTimeout(() => {
        if (!isReactionPayload && !isControlMessage) {
          const pending = get().messages[conversationId]?.find(
            (m) => m.id === `temp_${actualTempId}` || m.tempId === actualTempId
          )
          if (pending && pending.status === 'SENDING') {
            get().updateMessage(conversationId, `temp_${actualTempId}`, {
              error: true,
              status: 'FAILED'
            })
            toast.error(
              i18n.t('errors:failed_to_send_message_timeout', 'Failed to send message (Timeout).')
            )
          }
        }
        sendWatchdog = undefined
      }, 20000)

      void sendConversationMessage(
        conversationId,
        sendPayload,
        async (
          err: unknown,
          res: {
            ok: boolean
            msg?: RawServerMessage
            error?: string
            held?: boolean
            degraded?: boolean
            missingRecipients?: string[]
          }
        ) => {
          clearSendWatchdog()
          if (err) {
            logger.error('Socket timeout or error:', err)
            if (!isReactionPayload && !isControlMessage) {
              get().updateMessage(conversationId, `temp_${actualTempId}`, {
                error: true,
                status: 'FAILED'
              })
              toast.error(
                i18n.t('errors:failed_to_send_message_timeout', 'Failed to send message (Timeout).')
              )
            } else if (isReactionPayload) {
              const reactionData = parseReaction(data.content)
              if (reactionData) {
                get().removeLocalReaction(
                  conversationId,
                  reactionData.targetMessageId,
                  `temp_react_${actualTempId}`
                )
              }
            }
            return
          }

          if (res.ok && res.msg) {
            const msgId = res.msg.id
            import('@utils/crypto')
              .then(
                async ({
                  retrieveMessageKeySecurely,
                  storeMessageKeySecurely,
                  deleteMessageKeySecurely
                }) => {
                  const mk = await retrieveMessageKeySecurely(`temp_${actualTempId}`)
                  if (mk) {
                    await storeMessageKeySecurely(msgId, mk)
                    await deleteMessageKeySecurely(`temp_${actualTempId}`)
                  }
                }
              )
              .catch(captureAndLog)

            if (isReactionPayload) {
              const reactionData = parseReaction(data.content)
              if (reactionData) {
                const tempReactionId = `temp_react_${actualTempId}`
                get().replaceOptimisticReaction(
                  conversationId,
                  reactionData.targetMessageId,
                  tempReactionId,
                  {
                    ...reactionData,
                    id: res.msg.id,
                    userId: user.id,
                    isMessage: true
                  }
                )
              }
              return
            }
            if (isControlMessage) {
              return
            }
            const tempIdStr = `temp_${actualTempId}`
            const existingMsg = get().messages[conversationId]?.find(
              (m) => m.id === tempIdStr || m.tempId === actualTempId
            )

            let realFileUrl = existingMsg?.fileUrl
            let realFileKey = existingMsg?.fileKey
            let realFileKeyToken = existingMsg?.fileKeyToken
            try {
              if (
                data.content &&
                typeof data.content === 'string' &&
                data.content.startsWith('{')
              ) {
                const meta = JSON.parse(data.content) as {
                  type?: string
                  url?: string
                  key?: string
                  keyToken?: string
                  name?: string
                  size?: number
                  mimeType?: string
                  text?: string
                  storyAuthorId?: string
                  isReply?: boolean
                  storyText?: string
                  hasMedia?: boolean
                }
                if (meta.type === 'file' && meta.url) {
                  realFileUrl = meta.url
                  realFileKey = meta.key
                  if (meta.keyToken) realFileKeyToken = meta.keyToken
                }
              }
            } catch {}

            let finalContent = existingMsg !== undefined ? existingMsg.content : res.msg!.content

            if (!res.msg!.senderId && existingMsg?.senderId) {
              res.msg!.senderId = existingMsg.senderId
            }

            if (
              finalContent &&
              typeof finalContent === 'string' &&
              finalContent.trim().startsWith('{') &&
              finalContent.includes('"ciphertext"')
            ) {
              finalContent = '🔒 You sent this message (Encrypted)'
              import('@utils/crypto')
                .then(async ({ retrieveMessageKeySecurely }) => {
                  try {
                    const mk = await retrieveMessageKeySecurely(msgId)
                    if (mk) {
                      const { worker_crypto_secretbox_xchacha20poly1305_open_easy } =
                        await import('@lib/crypto-worker-proxy')
                      const sodium = await import('@lib/sodiumInitializer').then((m) =>
                        m.getSodium()
                      )

                      const parsed = JSON.parse(String(res.msg!.content)) as { ciphertext?: string }
                      const ciphertext = parsed.ciphertext
                      if (ciphertext) {
                        const combined = sodium.from_base64(
                          ciphertext,
                          sodium.base64_variants.URLSAFE_NO_PADDING
                        )
                        const nonce = combined.slice(0, 24)
                        const encrypted = combined.slice(24)
                        const decryptedBytes =
                          await worker_crypto_secretbox_xchacha20poly1305_open_easy(
                            encrypted,
                            nonce,
                            mk
                          )
                        const plainText = sodium.to_string(decryptedBytes)
                        get().updateMessage(conversationId, res.msg!.id, { content: plainText })
                      }
                    }
                  } catch (e) {
                    logger.error('Async self-decrypt failed in callback:', e)
                  }
                })
                .catch(captureAndLog)
            }
            const updatedMsg: Partial<Message> = {
              ...res.msg,
              id: asMessageId(res.msg.id),
              conversationId: asConversationId(res.msg.conversationId),
              senderId: asUserId(res.msg.senderId),
              sender: res.msg.sender
                ? { ...res.msg.sender, id: asUserId(res.msg.sender.id) }
                : undefined,
              repliedToId: res.msg.repliedToId ? asMessageId(res.msg.repliedToId) : undefined,
              tempId: typeof res.msg.tempId === 'number' ? res.msg.tempId : undefined,
              content: finalContent,
              repliedTo: existingMsg?.repliedTo,
              isBlindAttachment: existingMsg?.isBlindAttachment,
              linkPreview: existingMsg?.linkPreview,
              sentAt: existingMsg?.sentAt,
              fileUrl: realFileUrl,
              fileKey: realFileKey,
              fileKeyToken: realFileKeyToken,
              fileName: existingMsg?.fileName,
              fileType: existingMsg?.fileType,
              fileSize: existingMsg?.fileSize,
              duration: existingMsg?.duration,
              isSilent: existingMsg?.isSilent || isWhisper || undefined,
              ...(res.degraded
                ? { error: true, status: 'FAILED' as const }
                : { status: 'SENT' as const })
            }

            get().replaceOptimisticMessage(conversationId, actualTempId, updatedMsg)
            if (res.degraded && !isControlMessage) {
              toast.error(
                i18n.t(
                  'errors:message_delivery_degraded',
                  'Message could not be delivered to {{count}} recipient(s).',
                  { count: res.missingRecipients?.length ?? 1 }
                )
              )
            }
            if (res.held && !isControlMessage) {
              toast(
                i18n.t('chat:status.message_held', 'Waiting for the recipient to accept this chat.')
              )
            }
          } else if (!res.ok) {
            if (!isReactionPayload && !isControlMessage) {
              get().updateMessage(conversationId, `temp_${actualTempId}`, {
                error: true,
                status: 'FAILED'
              })
              if (reportSandboxLimit(res.error)) {
                toast.error(
                  i18n.t(
                    'errors:api_unverified_limited',
                    'Unverified accounts are limited. Verify your account to unlock this.'
                  )
                )
              } else if (res.error) {
                toast.error(
                  formatApiErrorCode(
                    res.error,
                    apiErrorTranslator((key, opts) => i18n.t(key, opts))
                  ) ?? i18n.t('errors:api_unknown')
                )
              }
            } else if (isReactionPayload) {
              const reactionData = parseReaction(data.content)
              if (reactionData) {
                get().removeLocalReaction(
                  conversationId,
                  reactionData.targetMessageId,
                  `temp_react_${actualTempId}`
                )
              }
              toast.error(i18n.t('errors:failed_to_send_reaction', 'Failed to send reaction'))
            }
          }
        }
      )
    } catch (error) {
      clearSendWatchdog()
      logger.error('Failed to encrypt/send:', error)
      if (!isReactionPayload) {
        get().updateMessage(conversationId, `temp_${actualTempId}`, {
          error: true,
          status: 'FAILED'
        })
      } else {
        const reactionData = parseReaction(data.content)
        if (reactionData) {
          get().removeLocalReaction(
            conversationId,
            reactionData.targetMessageId,
            `temp_react_${actualTempId}`
          )
        }
      }
    }
  },

  processOfflineQueue: async () => {
    if (offlineQueueBusy) {
      offlineQueueRerunNeeded = true
      return
    }
    offlineQueueBusy = true
    try {
      const queue = await getQueueItems()
      if (queue.length === 0) {
        clearOfflineQueueRetryTimer()
        return
      }

      const socket = transportClient
      if (!socket?.connected) return

      const now = Date.now()
      const eligible: typeof queue = []
      let nextRetryAt = Number.POSITIVE_INFINITY
      for (const item of queue) {
        if (now - item.timestamp > OFFLINE_QUEUE_MAX_AGE_MS) {
          logger.warn(
            `[Queue] Dropping message ${item.tempId} after ${OFFLINE_QUEUE_MAX_AGE_MS}ms.`
          )
          await removeFromQueue(item.tempId)
          get().updateMessage(item.conversationId, `temp_${item.tempId}`, {
            error: true,
            status: 'FAILED'
          })
          continue
        }
        if (typeof item.nextRetryAt === 'number' && item.nextRetryAt > now) {
          nextRetryAt = Math.min(nextRetryAt, item.nextRetryAt)
          continue
        }
        eligible.push(item)
      }
      if (eligible.length === 0) {
        scheduleOfflineQueueRetry(nextRetryAt)
        return
      }

      const sendingBatch: Message[] = []
      for (const item of eligible) {
        const existing = get().messages[item.conversationId]?.find(
          (m) => m.id === `temp_${item.tempId}`
        )
        if (existing) sendingBatch.push({ ...existing, status: 'SENDING', error: false })
      }
      if (sendingBatch.length > 0) {
        set((state) => {
          const convUpdates = new Map<string, Message[]>()
          for (const m of sendingBatch) {
            const list = convUpdates.get(m.conversationId) || [
              ...(state.messages[m.conversationId] || [])
            ]
            const idx = list.findIndex((x) => x.id === m.id)
            if (idx !== -1) {
              list[idx] = m
              convUpdates.set(m.conversationId, list)
            }
          }
          return { messages: { ...state.messages, ...Object.fromEntries(convUpdates) } }
        })
        shadowVault.upsertMessages(sendingBatch).catch(captureAndLog)
      }

      for (const item of eligible) {
        const { tempId, conversationId, data, attempt } = item

        const payloadData = data as Partial<Message> & {
          sessionId?: string
          silent?: boolean
          control?: boolean
        }

        const sendPayload: MessageSendPayload = {
          conversationId: asConversationId(conversationId),
          content: payloadData.content || '',
          tempId: tempId,
          sessionId: payloadData.sessionId ?? undefined,
          expiresAt: payloadData.expiresAt ?? undefined,
          repliedToId: payloadData.repliedToId ?? undefined,
          isViewOnce: payloadData.isViewOnce ?? false,
          silent: payloadData.silent === true || undefined
        }

        await new Promise<void>((resolve) => {
          const timeoutId = setTimeout(() => {
            logger.error(`[Queue] Timeout waiting for ACK for message ${tempId}`)
            const retryAt = Date.now() + offlineQueueBackoffDelay(attempt + 1)
            nextRetryAt = Math.min(nextRetryAt, retryAt)
            updateQueueAttempt(tempId, attempt + 1, retryAt).then(() => resolve())
          }, 5000)

          void sendConversationMessage(
            conversationId,
            sendPayload,
            async (
              err: unknown,
              res: {
                ok: boolean
                msg?: RawServerMessage
                error?: string
                held?: boolean
                degraded?: boolean
                missingRecipients?: string[]
              }
            ) => {
              clearTimeout(timeoutId)
              if (!err && res && res.ok && res.msg) {
                await removeFromQueue(tempId)

                const msgId = res.msg.id
                import('@utils/crypto')
                  .then(
                    async ({
                      retrieveMessageKeySecurely,
                      storeMessageKeySecurely,
                      deleteMessageKeySecurely
                    }) => {
                      const mk = await retrieveMessageKeySecurely(`temp_${tempId}`)
                      if (mk) {
                        await storeMessageKeySecurely(msgId, mk)
                        await deleteMessageKeySecurely(`temp_${tempId}`)
                      }
                    }
                  )
                  .catch(captureAndLog)

                const silentPayload = parseSilent(payloadData.content)
                const isReactionPayload = !!parseReaction(payloadData.content)
                const isEditPayload = !!parseEdit(payloadData.content)

                const isCallInit = silentPayload?.type === 'CALL_INIT'
                const isGhostSync = silentPayload?.type === 'GHOST_SYNC'
                const isUnsend = silentPayload?.type === 'UNSEND'
                const isReactionRemove = silentPayload?.type === 'reaction_remove'
                const isCover = silentPayload?.type === 'COVER'
                const isPollControl =
                  silentPayload?.type === 'poll_vote' || silentPayload?.type === 'poll_terminate'
                const isPinControl =
                  silentPayload?.type === 'pin_message' || silentPayload?.type === 'unpin_message'
                const isSystemKeyRequest =
                  silentPayload?.type === 'SYSTEM_KEY_REQUEST' ||
                  (typeof payloadData.content === 'string' &&
                    payloadData.content.includes('SYSTEM_KEY_REQUEST')) ||
                  (typeof payloadData.content === 'string' &&
                    payloadData.content.includes('GROUP_KEY_DISTRIBUTION'))

                const isControlMessage =
                  payloadData.control === true ||
                  isCallInit ||
                  isGhostSync ||
                  isUnsend ||
                  isReactionRemove ||
                  isCover ||
                  isEditPayload ||
                  isReactionPayload ||
                  isSystemKeyRequest ||
                  isPollControl ||
                  isPinControl

                if (res.held && !isControlMessage) {
                  toast(
                    i18n.t(
                      'chat:status.message_held',
                      'Waiting for the recipient to accept this chat.'
                    )
                  )
                }

                if (isReactionPayload) {
                  const reactionData = parseReaction(payloadData.content)
                  if (reactionData) {
                    const tempReactionId = `temp_react_${tempId}`
                    get().replaceOptimisticReaction(
                      conversationId,
                      reactionData.targetMessageId,
                      tempReactionId,
                      {
                        id: res.msg.id,
                        emoji: reactionData.emoji,
                        userId: useAuthStore.getState().user!.id,
                        isMessage: true
                      }
                    )
                  }
                  resolve()
                  return
                }

                if (isControlMessage) {
                  resolve()
                  return
                }

                const existingMsg = get().messages[conversationId]?.find(
                  (m) => m.id === `temp_${tempId}` || m.tempId === tempId || m.id === res.msg!.id
                )

                let realFileUrl = existingMsg?.fileUrl
                let realFileKey = existingMsg?.fileKey
                let realFileKeyToken = existingMsg?.fileKeyToken
                try {
                  if (
                    payloadData.content &&
                    typeof payloadData.content === 'string' &&
                    payloadData.content.startsWith('{')
                  ) {
                    const meta = JSON.parse(payloadData.content) as {
                      type?: string
                      url?: string
                      key?: string
                      keyToken?: string
                      name?: string
                      size?: number
                      mimeType?: string
                      text?: string
                      storyAuthorId?: string
                      isReply?: boolean
                      storyText?: string
                      hasMedia?: boolean
                    }
                    if (meta.type === 'file' && meta.url) {
                      realFileUrl = meta.url
                      realFileKey = meta.key
                      if (meta.keyToken) realFileKeyToken = meta.keyToken
                    }
                  }
                } catch {}

                let finalContent =
                  existingMsg !== undefined ? existingMsg.content : res.msg!.content

                if (
                  finalContent &&
                  typeof finalContent === 'string' &&
                  finalContent.trim().startsWith('{') &&
                  finalContent.includes('"ciphertext"')
                ) {
                  finalContent = '🔒 You sent this message (Encrypted)'
                  import('@utils/crypto')
                    .then(async ({ retrieveMessageKeySecurely }) => {
                      try {
                        const mk = await retrieveMessageKeySecurely(msgId)
                        if (mk) {
                          const { worker_crypto_secretbox_xchacha20poly1305_open_easy } =
                            await import('@lib/crypto-worker-proxy')
                          const sodium = await import('@lib/sodiumInitializer').then((m) =>
                            m.getSodium()
                          )

                          const parsed = JSON.parse(String(res.msg!.content)) as {
                            ciphertext?: string
                          }
                          const ciphertext = parsed.ciphertext
                          if (ciphertext) {
                            const combined = sodium.from_base64(
                              ciphertext,
                              sodium.base64_variants.URLSAFE_NO_PADDING
                            )
                            const nonce = combined.slice(0, 24)
                            const encrypted = combined.slice(24)
                            const decryptedBytes =
                              await worker_crypto_secretbox_xchacha20poly1305_open_easy(
                                encrypted,
                                nonce,
                                mk
                              )
                            const plainText = sodium.to_string(decryptedBytes)
                            get().updateMessage(conversationId, res.msg!.id, { content: plainText })
                          }
                        }
                      } catch (e) {
                        logger.error('Async self-decrypt failed in offline queue callback:', e)
                      }
                    })
                    .catch(captureAndLog)
                }
                const updatedMsg: Partial<Message> = {
                  ...res.msg,
                  id: asMessageId(res.msg.id),
                  conversationId: asConversationId(res.msg.conversationId),
                  senderId: asUserId(res.msg.senderId),
                  sender: res.msg.sender
                    ? { ...res.msg.sender, id: asUserId(res.msg.sender.id) }
                    : undefined,
                  repliedToId: res.msg.repliedToId ? asMessageId(res.msg.repliedToId) : undefined,
                  tempId: typeof res.msg.tempId === 'number' ? res.msg.tempId : undefined,
                  content: finalContent,
                  repliedTo: existingMsg?.repliedTo,
                  isBlindAttachment: existingMsg?.isBlindAttachment,
                  linkPreview: existingMsg?.linkPreview,
                  sentAt: existingMsg?.sentAt,
                  fileUrl: realFileUrl,
                  fileKey: realFileKey,
                  fileKeyToken: realFileKeyToken,
                  fileName: existingMsg?.fileName,
                  fileType: existingMsg?.fileType,
                  fileSize: existingMsg?.fileSize,
                  duration: existingMsg?.duration,
                  isSilent: existingMsg?.isSilent || payloadData.silent === true || undefined,
                  ...(res.degraded
                    ? { error: true, status: 'FAILED' as const }
                    : { status: 'SENT' as const })
                }

                get().replaceOptimisticMessage(conversationId, tempId, updatedMsg)
                if (res.degraded) {
                  toast.error(
                    i18n.t(
                      'errors:message_delivery_degraded',
                      'Message could not be delivered to {{count}} recipient(s).',
                      { count: res.missingRecipients?.length ?? 1 }
                    )
                  )
                }
              } else {
                logger.error(`[Queue] Failed to send queued message ${tempId}:`, res.error)
                const retryAt = Date.now() + offlineQueueBackoffDelay(attempt + 1)
                nextRetryAt = Math.min(nextRetryAt, retryAt)
                await updateQueueAttempt(tempId, attempt + 1, retryAt)
              }
              resolve()
            }
          )
        })

        await new Promise((r) => setTimeout(r, 100))
      }
      scheduleOfflineQueueRetry(nextRetryAt)
    } finally {
      offlineQueueBusy = false
      if (offlineQueueRerunNeeded) {
        offlineQueueRerunNeeded = false
        get().processOfflineQueue().catch(captureAndLog)
      }
    }
  },

  loadMessagesForConversation: async (id, options) => {
    if (id.startsWith('burner_')) return
    if (get().isFetchingMore[id]) return
    markPerf('messages:load:start')
    set((state) => ({ isFetchingMore: { ...state.isFetchingMore, [id]: true } }))

    void import('@lib/mailboxDelivery')
      .then((module) => {
        module.markMailboxActive?.()
        module.prefetchOwnMailboxProof?.(id)
      })
      .catch(() => {})

    try {
      const conv = useConversationStore.getState().conversations.find((c) => c.id === id)
      if (conv) {
        for (const participant of conv.participants) {
          const encryptedProfile = (participant as { encryptedProfile?: string | null })
            .encryptedProfile
          const userId = getParticipantUserId(participant)
          if (!encryptedProfile || !userId) continue
          void useProfileStore
            .getState()
            .decryptAndCache(userId, encryptedProfile)
            .catch(() => undefined)
        }
      }

      // Render local history first; message-request status is a banner, not a render gate.
      markPerf('messages:vault:start')
      const localMessagesRaw = await shadowVault.getMessagesByConversation(id, 50)
      markPerf('messages:vault:end')
      measurePerf('messages:vault-decrypt', 'messages:vault:start', 'messages:vault:end')
      if (localMessagesRaw.length > 0) {
        const localProcessed = processMessagesAndReactions(localMessagesRaw, [])
        const localEnriched = enrichMessagesWithSenderProfile(id, localProcessed)
        set((state) => ({
          messages: { ...state.messages, [id]: localEnriched },
          hasLoadedHistory: { ...state.hasLoadedHistory, [id]: true },
          serverHasMore: { ...state.serverHasMore, [id]: false }
        }))
      } else {
        set((state) => ({
          hasLoadedHistory: { ...state.hasLoadedHistory, [id]: true },
          serverHasMore: { ...state.serverHasMore, [id]: false }
        }))
      }

      if (options?.refreshRequest !== false && conv && !conv.isGroup) {
        await get()
          .refreshMessageRequest(id)
          .catch(() => undefined)
      }
    } catch (e) {
      logger.error('[Local Vault] Failed to load messages from IndexedDB:', e)
      set((state) => ({ hasLoadedHistory: { ...state.hasLoadedHistory, [id]: true } }))
    } finally {
      markPerf('messages:load:end')
      measurePerf('messages:load', 'messages:load:start', 'messages:load:end')
      set((state) => ({ isFetchingMore: { ...state.isFetchingMore, [id]: false } }))
    }
  },

  loadPreviousMessages: async (conversationId) => {
    if (conversationId.startsWith('burner_')) return
    const { isFetchingMore, hasMore, messages } = get()
    if (isFetchingMore[conversationId] || !hasMore[conversationId]) return
    const currentMessages = messages[conversationId] || []
    const oldestMessage = currentMessages[0]
    if (!oldestMessage) return

    set((state) => ({ isFetchingMore: { ...state.isFetchingMore, [conversationId]: true } }))
    try {
      const localMessages = await shadowVault.getMessagesByConversation(
        conversationId,
        50,
        oldestMessage.createdAt
      )
      flushIncomingBatch(conversationId)
      reconstructDirectParticipants(conversationId, localMessages)
      set((state) => {
        const existingMessages = state.messages[conversationId] || []
        const combined = [...localMessages, ...existingMessages]
        const uniqueMessages = Array.from(new Map(combined.map((m) => [m.id, m])).values())
        const allMessages = processMessagesAndReactions(uniqueMessages, [])
        const enrichedMessages = enrichMessagesWithSenderProfile(conversationId, allMessages)
        const MAX_MESSAGES_IN_RAM = 150
        const prunedMessages =
          enrichedMessages.length > MAX_MESSAGES_IN_RAM
            ? enrichedMessages.slice(enrichedMessages.length - MAX_MESSAGES_IN_RAM)
            : enrichedMessages
        return {
          messages: { ...state.messages, [conversationId]: prunedMessages },
          hasMore: { ...state.hasMore, [conversationId]: localMessages.length === 50 }
        }
      })
    } catch (error) {
      logger.error('Failed to load previous messages from Local Vault', error)
    } finally {
      set((state) => ({ isFetchingMore: { ...state.isFetchingMore, [conversationId]: false } }))
    }
  },

  loadMessageContext: async (messageId: string) => {
    try {
      const targetMessage = await shadowVault.getMessage(messageId)

      if (!targetMessage || !targetMessage.conversationId) {
        logger.warn(`[Local Vault] Message ${messageId} not found in the local database.`)
        return
      }

      const convoId = targetMessage.conversationId

      const localMessages = await shadowVault.getMessagesByConversation(convoId, 100)
      flushIncomingBatch(convoId)

      reconstructDirectParticipants(convoId, localMessages)

      set((state) => {
        const existingMessages = state.messages[convoId] || []
        const combined = [...existingMessages, ...localMessages]

        const uniqueMessages = Array.from(new Map(combined.map((m) => [m.id, m])).values())

        const finalMessages = processMessagesAndReactions(uniqueMessages, [])
        const enrichedMessages = enrichMessagesWithSenderProfile(convoId, finalMessages)

        return {
          messages: { ...state.messages, [convoId]: enrichedMessages },
          hasMore: { ...state.hasMore, [convoId]: true }
        }
      })
    } catch (error) {
      logger.error(`Failed to load context for message ${messageId} from Local Vault`, error)
    }
  },

  addOptimisticMessage: (conversationId, message) => {
    flushIncomingBatch(conversationId)
    shadowVault.upsertMessages([message]).catch(captureAndLog)
    set((state) => {
      const currentMessages = state.messages[conversationId] || []
      if (
        currentMessages.some(
          (m) => m.id === message.id || (m.tempId && message.tempId && m.tempId === message.tempId)
        )
      ) {
        return state
      }
      return { messages: { ...state.messages, [conversationId]: [...currentMessages, message] } }
    })
  },

  addIncomingMessage: async (conversationId, message) => {
    while (get().isFetchingMore[conversationId]) {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }

    try {
      return await enqueueConversationJob(conversationId, 'addIncomingMessage', () =>
        get().doAddIncomingMessage(conversationId, message)
      )
    } finally {
      if (!hasPendingConversationJobs(conversationId)) {
        scheduleIncomingBatchFlush(conversationId)
      }
    }
  },

  doAddIncomingMessage: async (conversationId, message) => {
    const currentUser = useAuthStore.getState().user

    if (!message.tempId) {
      const existing = get().messages[conversationId]?.find((m) => m.id === message.id)
      if (existing && !isFailedDecryptMessage(existing)) return existing
    }

    if (
      typeof message.content === 'string' &&
      (message.content.includes('SYSTEM_KEY_REQUEST') ||
        message.content.includes('GROUP_KEY_DISTRIBUTION') ||
        message.content.includes('"type":"GROUP_KEY"'))
    ) {
      try {
        const decryptedControl = await decryptMessageObject(message)

        if (decryptedControl) {
          await evaluateControlMessage(decryptedControl, conversationId)
        }
      } catch (e) {
        logger.warn(`[Control Message] Failed to process ${message.type} silently.`, e)
      }
      return null
    }

    let decrypted = await decryptMessageObject(message)
    if (!decrypted) return null
    const decryptedMsg = decrypted

    reconstructDirectParticipants(conversationId, [decryptedMsg])
    void (async () => {
      try {
        const conv = useConversationStore
          .getState()
          .conversations.find((c) => c.id === conversationId)
        if (!conv || conv.isGroup) return
        const { noteDirectMessageContact } = await import('@lib/contactStore')
        const senderEp = decryptedMsg.sender?.encryptedProfile ?? null
        await noteDirectMessageContact({
          conversationId,
          senderId: decryptedMsg.senderId,
          encryptedProfile: senderEp
        })

        if (senderEp) {
          const currentUser = useAuthStore.getState().user
          if (decryptedMsg.senderId !== currentUser?.id) {
            const peer = conv.participants.find(
              (p) => getParticipantUserId(p) === String(decryptedMsg.senderId)
            )
            if (peer && peer.encryptedProfile !== senderEp) {
              useConversationStore.getState().updateParticipantDetails({
                id: asUserId(String(decryptedMsg.senderId)),
                encryptedProfile: senderEp
              })
            }
          }
        }
      } catch (e) {
        logger.warn('[ContactStore] Failed to record contact from an incoming message:', e)
      }
    })()

    if (currentUser) {
      const groupConv = useConversationStore
        .getState()
        .conversations.find((c) => c.id === conversationId)
      if (groupConv?.isGroup && groupConv.participants.length === 0) {
        useConversationStore.getState().addOrUpdateConversation(groupConv)
      }
    }

    if (currentUser && decrypted.senderId === currentUser.id && message.tempId) {
      const optimistic = get().messages[conversationId]?.find(
        (m) => m.tempId && String(m.tempId) === String(message.tempId)
      )
      if (optimistic) {
        decrypted = {
          ...decrypted,
          id: message.id,
          tempId: message.tempId,
          createdAt: message.createdAt,
          receipt: message.receipt ?? optimistic.receipt
        }
      }
    }

    if (decrypted.content === 'waiting_for_key' || decrypted.error) {
      const existing = await shadowVault.getMessage(decrypted.id)
      if (
        existing &&
        !existing.isDeletedLocal &&
        existing.content &&
        !existing.content.startsWith('[') &&
        existing.content !== 'waiting_for_key'
      ) {
        logger.warn(
          `[Shield] Prevented overwriting valid local message ${decrypted.id} with failure.`
        )
        return existing
      }

      logger.debug(`[Ratchet] Decryption failed for ${message.id}. Retrying once in 500ms...`)
      await new Promise((r) => setTimeout(r, 500))
      const retriedDecrypted = await decryptMessageObject(message)
      if (!retriedDecrypted) return null
      decrypted = retriedDecrypted
    }

    if (decrypted.repliedToId && !decrypted.repliedTo) {
      try {
        const repliedMessage = await shadowVault.getMessage(decrypted.repliedToId)
        if (repliedMessage) {
          decrypted.repliedTo = repliedMessage
        }
      } catch (e) {
        logger.error('[Vault] Failed to fetch replied message locally', e)
      }
    }

    if (decrypted.repliedTo?.isViewOnce) {
      decrypted = { ...decrypted, repliedTo: redactViewOnceQuote(decrypted.repliedTo) }
    }

    const decryptDidNotSucceed =
      decrypted.error === true ||
      decrypted.content === 'waiting_for_key' ||
      decrypted.type === 'SYSTEM'
    if (decrypted.isViewOnce && !decryptDidNotSucceed) {
      if (!isValidIncomingViewOnce(decrypted)) {
        logger.warn('[ViewOnce] Ignoring invalid incoming view-once payload')
        decrypted = { ...decrypted, ...viewOnceErasedFields('invalid') }
      } else if (isViewOnceExpired(decrypted)) {
        decrypted = { ...decrypted, ...viewOnceErasedFields('expired') }
      }
    }

    if (await evaluateControlMessage(decrypted, conversationId)) {
      return null
    }

    const conversation = (await import('@store/conversation')).useConversationStore
      .getState()
      .conversations.find((c) => c.id === conversationId)
    const isGroup = conversation?.isGroup ?? false

    if (
      !isGroup &&
      currentUser &&
      decrypted.senderId !== currentUser.id &&
      decrypted.type !== 'SYSTEM'
    ) {
      try {
        const { getGroupSenderState, saveGroupSenderState } = await import('@lib/keychainDb')
        const senderState = await getGroupSenderState(conversationId)
        if (senderState) {
          await saveGroupSenderState({
            ...senderState,
            requiresImmediateRotation: true
          })
        }
      } catch (e) {
        logger.warn('[PCS] Failed to mark opportunistic rotation:', e)
      }
    }

    if (
      decrypted.type !== 'SYSTEM' &&
      String(decrypted.type) !== 'SYSTEM_KEY_REQUEST' &&
      (decrypted.error ||
        decrypted.content === 'waiting_for_key' ||
        decrypted.content?.startsWith('['))
    ) {
      const existing = await shadowVault.getMessage(decrypted.id)
      if (
        existing &&
        !existing.isDeletedLocal &&
        existing.content &&
        !existing.content.startsWith('[')
      ) {
        logger.warn(
          `[Shield] Prevented overwriting valid local message ${decrypted.id} with failure.`
        )
        return existing
      }

      set((state) => ({
        pendingDecryptions: [
          ...state.pendingDecryptions.filter((m) => String(m.id) !== String(decrypted.id)),
          decrypted
        ]
      }))

      const now = Date.now()
      const repairKey = `last_repair_${conversationId}` as const
      const failCountKey = `fail_count_${conversationId}`
      const lastRepair = (window[repairKey as keyof Window] as number) || 0
      const currentFailCount = parseInt(sessionStorage.getItem(failCountKey) || '0', 10)

      const isTooOld = decrypted.content === '[Message too old to decrypt]'

      if (!isTooOld && now - lastRepair > 15000) {
        window[repairKey as keyof Window] = now as never
        const newFailCount = currentFailCount + 1
        sessionStorage.setItem(failCountKey, newFailCount.toString())

        if (newFailCount > 3) {
          logger.error(
            `[Auto-Heal] Critical! Decryption failed >3x for conversation ${conversationId}. Triggering a full PROTOCOL_RESET...`
          )
          sessionStorage.setItem(failCountKey, '0')

          get().sendMessage(
            conversationId,
            { content: JSON.stringify({ type: 'PROTOCOL_RESET' }) },
            undefined,
            { control: true }
          )
        } else {
          const failedSenderId = decrypted.senderId
          const { emitGroupKeyRequest } = await import('@lib/transportClient')
          if (failedSenderId) {
            const { resolvePseudonymToUserId } = await import('@utils/crypto')
            const targetUserId = resolvePseudonymToUserId(conversationId, failedSenderId)
            if (targetUserId) {
              logger.warn(
                `[Auto-Heal] Key out of sync (Failed ${newFailCount}x). Targeted request to sender ${targetUserId.slice(0, 8)}…`
              )
              emitGroupKeyRequest(conversationId, targetUserId)
            } else {
              logger.warn(
                `[Auto-Heal] Key out of sync (Failed ${newFailCount}x). Pseudonym not in the map — broadcast fallback.`
              )
              emitGroupKeyRequest(conversationId)
            }
          } else {
            logger.warn(
              `[Auto-Heal] Key out of sync (Failed ${newFailCount}x). Unknown sender — broadcast fallback.`
            )
            emitGroupKeyRequest(conversationId)
          }
        }
      }
    } else {
      sessionStorage.setItem(`fail_count_${conversationId}`, '0')
    }

    const reactionPayload = parseReaction(decrypted.content)
    const editPayload = parseEdit(decrypted.content)
    const silentPayload = parseSilent(decrypted.content)

    if (
      isGroup &&
      !silentPayload &&
      !reactionPayload &&
      !editPayload &&
      decrypted.type !== 'SYSTEM'
    ) {
      const { canSenderSendMessages } = await import('@lib/groupPermissions')
      const { getGroupMembers } = await import('@lib/groupPseudonyms')
      const rawSender = String(decrypted.senderId)
      const resolvedSender = resolvePseudonymToUserId(conversationId, rawSender)
      const knownSender =
        resolvedSender !== undefined ||
        getGroupMembers(conversationId)?.some((m) => m.userId === rawSender) === true
      if (knownSender && !canSenderSendMessages(conversationId, rawSender)) {
        logger.debug('[Group] Dropped message from a non-admin sender in an admins-only group')
        return null
      }
    }

    const cleanUpOptimisticBubble = () => {
      if (message.tempId && currentUser && message.senderId === currentUser.id) {
        const tempIdStr = `temp_${message.tempId}`
        const tempIdDashStr = `temp-${message.tempId}`

        set((state) => ({
          messages: {
            ...state.messages,
            [conversationId]: (state.messages[conversationId] || []).filter(
              (m) => m.id !== tempIdStr && m.id !== tempIdDashStr
            )
          }
        }))

        import('@lib/shadowVaultDb').then(({ shadowVault }) => {
          shadowVault.deleteMessage(tempIdStr).catch(() => {})
          shadowVault.deleteMessage(tempIdDashStr).catch(() => {})
        })
      }
    }

    if (silentPayload) {
      flushIncomingBatch(conversationId)

      if (
        silentPayload.type === 'STORY_KEY' ||
        silentPayload.type === 'STORY_DELETE' ||
        silentPayload.type === 'STORY_VIEW' ||
        silentPayload.type === 'STORY_REACTION'
      ) {
        cleanUpOptimisticBubble()
        const { handleStoryControlMessage } = await import('@lib/storyInbox')
        await handleStoryControlMessage({
          conversationId: String(conversationId),
          senderId: String(decrypted.senderId),
          createdAt: decrypted.createdAt,
          payload: silentPayload
        })
        return null
      }

      if (silentPayload.type === 'CALL_INIT' && silentPayload.key) {
        cleanUpOptimisticBubble()
        import('@store/callStore').then((m) => {
          m.useCallStore.getState().setCallKey(silentPayload.key!)
        })
        return decrypted
      }

      if (silentPayload.type === 'GHOST_SYNC') {
        cleanUpOptimisticBubble()
        logger.debug(
          `[Ghost Sync] Received sync from ${decrypted.senderId}. Settle ratchet state silently.`
        )
        return decrypted
      }

      if (silentPayload.type === 'PROFILE_SYNC' && silentPayload.profileKey) {
        cleanUpOptimisticBubble()
        try {
          const { resolveCanonicalProfileIdentity } = await import('@lib/messagePipeline')
          const canonicalId = await resolveCanonicalProfileIdentity(
            String(conversationId),
            String(decrypted.senderId || '')
          )
          const { saveProfileKey } = await import('@lib/keychainDb')
          const existing = await import('@lib/keychainDb').then((m) => m.getProfileKey(canonicalId))
          if (!existing) {
            await saveProfileKey(canonicalId, String(silentPayload.profileKey))
            logger.debug(`[ProfileSync] Profile key ${canonicalId} saved (silent fallback)`)
          }
        } catch (e) {
          logger.warn('[ProfileSync] Failed to save the profile key:', e)
        }
        return decrypted
      }

      if (silentPayload.type === 'COVER') {
        cleanUpOptimisticBubble()
        return null
      }

      if (silentPayload.type === 'group_system') {
        cleanUpOptimisticBubble()
        const { parseGroupSystemPayload, addIncomingGroupSystemNotice } =
          await import('@lib/groupSystemMessages')
        const event = parseGroupSystemPayload(decrypted.content)
        if (event) {
          await addIncomingGroupSystemNotice(
            conversationId,
            String(decrypted.senderId),
            event,
            decrypted.sender?.name
          )
        }
        return null
      }

      if (silentPayload.type === 'GROUP_KEY' && silentPayload.groupKey) {
        cleanUpOptimisticBubble()
        try {
          const gk = silentPayload.groupKey
          const { getMyPqIdentityKeyB64, storeReceivedSessionKey } = await import('@utils/crypto')
          const myIdentityKeyB64 = await getMyPqIdentityKeyB64()
          if (gk.targetDeviceKey && gk.targetDeviceKey !== myIdentityKeyB64) {
            return null
          }
          const realConvId = String(conversationId).replace(/:pw:[A-Za-z0-9_-]+$/, '')
          await storeReceivedSessionKey({
            conversationId: realConvId as ConversationId,
            encryptedKey: gk.key,
            type: 'GROUP_KEY',
            senderId: (gk.senderId || decrypted.senderId || '') as UserId,
            senderDeviceKey: gk.senderDeviceKey
          })
          logger.debug(`[T2] Pairwise GROUP_KEY stored for conv=${realConvId}`)
        } catch (e) {
          logger.warn('[T2] Failed to process pairwise GROUP_KEY:', e)
        }
        return null
      }

      if (silentPayload.type === 'UNSEND' && silentPayload.targetMessageId) {
        cleanUpOptimisticBubble()
        const targetId = asMessageId(silentPayload.targetMessageId)
        const currentMessages = get().messages[conversationId] || []
        const target = currentMessages.find((m) => m.id === targetId)

        if (target && target.senderId === decrypted.senderId) {
          get().removeMessage(conversationId, targetId)
        } else if (!target) {
          const stored = await shadowVault.getMessage(String(targetId)).catch(() => null)
          if (stored && stored.senderId !== decrypted.senderId) return null
          import('@lib/shadowVaultDb')
            .then((m) =>
              m.shadowVault.upsertMessages([
                {
                  id: targetId,
                  conversationId: asConversationId(conversationId),
                  isDeletedLocal: true,
                  content: null,
                  createdAt: decrypted.createdAt,
                  senderId: asUserId(decrypted.senderId)
                } as Message
              ])
            )
            .catch(captureAndLog)
          void usePinnedMessagesStore
            .getState()
            .unpin(conversationId, String(targetId))
            .catch(captureAndLog)
        }
        return null
      }

      if (
        silentPayload.type === 'reaction_remove' &&
        silentPayload.targetMessageId &&
        silentPayload.emoji
      ) {
        cleanUpOptimisticBubble()
        set((state) => {
          const currentMessages = state.messages[conversationId] || []
          const updatedMessages = currentMessages.map((m) => {
            if (m.id === silentPayload.targetMessageId) {
              const newReactions =
                m.reactions?.filter(
                  (r) => r.userId !== decrypted.senderId || r.emoji !== silentPayload.emoji
                ) || []
              const updatedMsg = { ...m, reactions: newReactions }
              shadowVault.upsertMessages([updatedMsg]).catch(captureAndLog)
              return updatedMsg
            }
            return m
          })
          return { messages: { ...state.messages, [conversationId]: updatedMessages } }
        })
        return null
      }

      if (silentPayload.type === 'poll_vote') {
        cleanUpOptimisticBubble()
        const payload = parsePollVotePayload(decrypted.content)
        if (payload) {
          const inMemory = get().messages[conversationId]?.find(
            (m) => m.id === payload.targetMessageId
          )
          const target = inMemory ?? (await shadowVault.getMessage(payload.targetMessageId))
          if (target?.poll) {
            const canonicalVoter =
              resolvePseudonymToUserId(conversationId, decrypted.senderId) ??
              String(decrypted.senderId)
            const nextPoll = applyPollVote(target.poll, canonicalVoter, {
              userId: canonicalVoter,
              optionIndexes: payload.optionIndexes,
              voteCount: payload.voteCount
            })
            if (nextPoll !== target.poll) {
              if (inMemory) {
                get().updateMessage(conversationId, payload.targetMessageId, { poll: nextPoll })
              } else {
                shadowVault.upsertMessages([{ ...target, poll: nextPoll }]).catch(captureAndLog)
              }
            }
          }
        }
        return null
      }

      if (silentPayload.type === 'poll_terminate') {
        cleanUpOptimisticBubble()
        const payload = parsePollTerminatePayload(decrypted.content)
        if (payload) {
          const inMemory = get().messages[conversationId]?.find(
            (m) => m.id === payload.targetMessageId
          )
          const target = inMemory ?? (await shadowVault.getMessage(payload.targetMessageId))
          if (target?.poll) {
            const canonicalSender =
              resolvePseudonymToUserId(conversationId, decrypted.senderId) ??
              String(decrypted.senderId)
            const nextPoll = applyPollTerminate(target.poll, canonicalSender)
            if (nextPoll !== target.poll) {
              if (inMemory) {
                get().updateMessage(conversationId, payload.targetMessageId, { poll: nextPoll })
              } else {
                shadowVault.upsertMessages([{ ...target, poll: nextPoll }]).catch(captureAndLog)
              }
            }
          }
        }
        return null
      }

      if (silentPayload.type === 'pin_message' || silentPayload.type === 'unpin_message') {
        cleanUpOptimisticBubble()
        if (!canSenderPinMessages(conversationId, decrypted.senderId)) return null
        if (silentPayload.type === 'unpin_message') {
          const unpinPayload = parseUnpinMessagePayload(decrypted.content)
          if (!unpinPayload) return null
          await usePinnedMessagesStore
            .getState()
            .unpin(conversationId, unpinPayload.targetMessageId)
          return null
        }
        const pinPayload = parsePinMessagePayload(decrypted.content)
        if (!pinPayload) return null
        const inMemory = get().messages[conversationId]?.find(
          (m) => m.id === pinPayload.targetMessageId
        )
        const target = inMemory ?? (await shadowVault.getMessage(pinPayload.targetMessageId))
        if (!target || target.isDeletedLocal || target.deletedAt) return null
        const canonicalSender =
          resolvePseudonymToUserId(conversationId, decrypted.senderId) ?? String(decrypted.senderId)
        await usePinnedMessagesStore.getState().applyPin(conversationId, {
          messageId: pinPayload.targetMessageId,
          pinnedAt: pinPayload.pinnedAt,
          expiresAt: pinExpiresAt(pinPayload.pinnedAt, pinPayload.pinDurationSeconds),
          pinnedBy: canonicalSender
        })
        return null
      }

      return null
    }

    if (reactionPayload) {
      flushIncomingBatch(conversationId)
      cleanUpOptimisticBubble()
      const reaction = {
        id: decrypted.id,
        messageId: reactionPayload.targetMessageId,
        emoji: reactionPayload.emoji,
        userId: decrypted.senderId,
        createdAt: decrypted.createdAt,
        user: decrypted.sender,
        isMessage: true
      }

      if (message.tempId && currentUser && message.senderId === currentUser.id) {
        const optimisticId = `temp_react_${message.tempId}`
        get().replaceOptimisticReaction(conversationId, reaction.messageId, optimisticId, reaction)
      } else {
        get().addLocalReaction(conversationId, reaction.messageId, reaction)
      }
      import('@lib/shadowVaultDb').then(({ shadowVault }) => {
        const targetId = String(reaction.messageId)
        shadowVault
          .getMessage(targetId)
          .then((targetMsg) => {
            if (targetMsg) {
              const existingReactions = targetMsg.reactions || []
              const updatedReactions = [
                ...existingReactions.filter((r) => r.userId !== reaction.userId),
                reaction
              ]
              shadowVault
                .upsertMessages([{ ...targetMsg, reactions: updatedReactions }])
                .catch(captureAndLog)
            }
          })
          .catch(captureAndLog)
      })
    } else if (editPayload) {
      flushIncomingBatch(conversationId)
      cleanUpOptimisticBubble()
      const editTarget =
        get().messages[conversationId]?.find((m) => m.id === editPayload.targetMessageId) ??
        (await shadowVault.getMessage(editPayload.targetMessageId))
      if (editTarget?.isViewOnce) {
        logger.warn('[ViewOnce] Ignoring edit for a view-once message')
        return null
      }
      set((state) => {
        const currentMessages = state.messages[conversationId] || []
        const updatedMessages = currentMessages.map((m) =>
          m.id === editPayload.targetMessageId
            ? { ...m, content: editPayload.text, isEdited: true }
            : m
        )
        const editedMsg = updatedMessages.find((m) => m.id === editPayload.targetMessageId)
        if (editedMsg) {
          shadowVault.upsertMessages([editedMsg]).catch(captureAndLog)

          import('@store/conversation')
            .then((m) => {
              const conv = m.useConversationStore
                .getState()
                .conversations.find((c) => c.id === conversationId)
              if (conv?.lastMessage?.id === editPayload.targetMessageId) {
                m.useConversationStore
                  .getState()
                  .updateConversationLastMessage(conversationId, editedMsg)
              }
            })
            .catch(captureAndLog)
        }

        return { messages: { ...state.messages, [conversationId]: updatedMessages } }
      })
    } else {
      const [enriched] = enrichMessagesWithSenderProfile(conversationId, [decrypted])
      if (!enriched) return decrypted
      const finalDecrypted = enriched

      if (message.tempId && currentUser && message.senderId === currentUser.id) {
        get().replaceOptimisticMessage(conversationId, message.tempId, finalDecrypted)
      } else {
        const currentMessagesBeforeSave = get().messages[conversationId] || []
        const pendingMessages = pendingIncomingBatches.get(conversationId)?.messages ?? []
        const alreadyKnown =
          currentMessagesBeforeSave.some(
            (m) => m.id === message.id && !isFailedDecryptMessage(m)
          ) || pendingMessages.some((m) => m.id === message.id && !isFailedDecryptMessage(m))
        const socket = transportClient
        const isLiveReadSafe =
          !finalDecrypted.error &&
          !!finalDecrypted.content &&
          finalDecrypted.content !== 'waiting_for_key' &&
          !(typeof finalDecrypted.content === 'string' && finalDecrypted.content.startsWith('['))

        if (
          socket?.connected &&
          currentUser &&
          finalDecrypted.senderId !== currentUser.id &&
          isLiveReadSafe
        ) {
          const liveIsGroup =
            useConversationStore.getState().conversations.find((c) => c.id === conversationId)
              ?.isGroup === true
          const sendLiveReceipt = () => {
            void sendDeliveryReceipts(
              conversationId,
              liveIsGroup,
              [
                {
                  id: finalDecrypted.id,
                  senderId: finalDecrypted.senderId,
                  sessionId: finalDecrypted.sessionId ?? null
                }
              ],
              'DELIVERED',
              (m) => {
                const sender = m.senderId as string
                return resolvePseudonymToUserId(conversationId, sender) ?? sender
              }
            ).catch((error: unknown) => logger.warn('[Receipt] live DELIVERED failed:', error))
          }

          if (isEphemeralReceipts(conversationId)) {
            scheduleEphemeralReceipt(conversationId, RECEIPT_JITTER_MAX_MS, sendLiveReceipt)
          } else {
            sendLiveReceipt()
          }
        }

        if (!alreadyKnown) {
          bufferIncomingMessage(conversationId, finalDecrypted)
        }

        const isViewingChat = window.location.pathname.includes(
          `/chat/${finalDecrypted.conversationId}`
        )
        if (
          !isViewingChat &&
          !finalDecrypted.isSilent &&
          finalDecrypted.senderId !== currentUser?.id
        ) {
          import('@store/dynamicIsland')
            .then(({ default: useDynamicIslandStore }) => {
              const sender = finalDecrypted.sender

              const senderName =
                sender?.name ||
                (sender as (typeof sender & { decryptedProfile?: { name?: string } }) | undefined)
                  ?.decryptedProfile?.name ||
                'Someone'
              let snippet = finalDecrypted.content || 'New secure message'
              if (finalDecrypted.poll) snippet = `📊 ${finalDecrypted.poll.question}`
              if (finalDecrypted.fileUrl || finalDecrypted.isBlindAttachment)
                snippet = 'Sent an attachment 📎'
              if (finalDecrypted.content && finalDecrypted.content.startsWith('🔒'))
                snippet = 'System message'

              useDynamicIslandStore.getState().addActivity(
                {
                  type: 'notification',
                  sender: sender || { name: senderName },
                  message: snippet,
                  link: `/chat/${finalDecrypted.conversationId}`
                } as Parameters<
                  ReturnType<typeof useDynamicIslandStore.getState>['addActivity']
                >[0],
                4000
              )
            })
            .catch(captureAndLog)
        }
      }
    }

    return decrypted
  },

  replaceOptimisticMessage: async (conversationId, tempId, newMessage) => {
    flushIncomingBatch(conversationId)
    const tempIdStr = `temp_${tempId}`
    const tempIdDashStr = `temp-${tempId}`

    const existingTombstone =
      (await shadowVault.getMessage(tempIdStr)) || (await shadowVault.getMessage(tempIdDashStr))

    if (existingTombstone && existingTombstone.isDeletedLocal) {
      await shadowVault.deleteMessage(tempIdStr)
      await shadowVault.deleteMessage(tempIdDashStr)
      await shadowVault.upsertMessages([
        {
          ...newMessage,
          id: newMessage.id!,
          conversationId,
          isDeletedLocal: true,
          content: null,
          fileUrl: undefined
        } as Message
      ])

      set((state) => ({
        messages: {
          ...state.messages,
          [conversationId]: (state.messages[conversationId] || []).filter(
            (m) =>
              String(m.tempId) !== String(tempId) &&
              m.id !== tempIdStr &&
              m.id !== tempIdDashStr &&
              m.id !== newMessage.id
          )
        }
      }))
      return
    }

    await shadowVault.deleteMessage(tempIdStr)
    await shadowVault.deleteMessage(tempIdDashStr)

    set((state) => {
      const currentMessages = state.messages[conversationId] || []

      const oldMsg = currentMessages.find(
        (m) =>
          (tempId && String(m.tempId) === String(tempId)) ||
          m.id === tempIdStr ||
          m.id === tempIdDashStr ||
          m.id === newMessage.id
      )

      const filteredMessages = currentMessages.filter(
        (m) =>
          String(m.tempId) !== String(tempId) &&
          m.id !== tempIdStr &&
          m.id !== tempIdDashStr &&
          m.id !== newMessage.id
      )

      const newMsgIdStr = newMessage.id ? String(newMessage.id) : ''

      const pendingKey = newMsgIdStr ? `${newMessage.conversationId}:${newMsgIdStr}` : ''
      const pending = pendingKey ? pendingReceipts[pendingKey] : undefined

      const finalReceipt = pending ?? newMessage.receipt ?? oldMsg?.receipt

      if (pending && pendingKey) {
        delete pendingReceipts[pendingKey]
      }

      let finalMessage: Message = {
        ...oldMsg,
        ...(newMessage as Message),
        receipt: finalReceipt,
        content: newMessage.content !== undefined ? newMessage.content : oldMsg?.content,
        fileUrl: newMessage.fileUrl !== undefined ? newMessage.fileUrl : oldMsg?.fileUrl,
        fileKey: newMessage.fileKey !== undefined ? newMessage.fileKey : oldMsg?.fileKey,
        fileKeyToken:
          newMessage.fileKeyToken !== undefined ? newMessage.fileKeyToken : oldMsg?.fileKeyToken,
        fileName: newMessage.fileName !== undefined ? newMessage.fileName : oldMsg?.fileName,
        fileType: newMessage.fileType !== undefined ? newMessage.fileType : oldMsg?.fileType,
        fileSize: newMessage.fileSize !== undefined ? newMessage.fileSize : oldMsg?.fileSize,
        duration: newMessage.duration !== undefined ? newMessage.duration : oldMsg?.duration,
        isBlindAttachment:
          newMessage.isBlindAttachment !== undefined
            ? newMessage.isBlindAttachment
            : oldMsg?.isBlindAttachment,
        repliedTo: newMessage.repliedTo !== undefined ? newMessage.repliedTo : oldMsg?.repliedTo,
        tempId: oldMsg?.tempId || tempId,
        optimistic: false
      }

      if (oldMsg?.fileUrl?.startsWith('blob:') && oldMsg.fileUrl !== finalMessage.fileUrl) {
        try {
          URL.revokeObjectURL(oldMsg.fileUrl)
        } catch {}
      }

      if (
        finalMessage.isViewOnce &&
        !finalMessage.error &&
        finalMessage.status !== 'FAILED' &&
        isOwnSenderId(conversationId, finalMessage.senderId)
      ) {
        const fileKeyForCleanup = oldMsg?.fileKey ?? finalMessage.fileKey
        finalMessage = { ...finalMessage, ...viewOnceSenderErasedFields() }
        if (fileKeyForCleanup) {
          void cleanupViewOnceLocalMedia({
            ...finalMessage,
            fileKey: fileKeyForCleanup,
            fileUrl: oldMsg?.fileUrl
          }).catch(captureAndLog)
        }
        import('@utils/crypto')
          .then((m) => m.deleteMessageKeySecurely(finalMessage.id))
          .catch(captureAndLog)
      }

      shadowVault.upsertMessages([finalMessage]).catch(captureAndLog)

      const newMessages = [...filteredMessages, finalMessage]
        .sort(compareMessagesByOrder)
        .filter((m) => m.type !== 'SYSTEM' && String(m.type) !== 'SYSTEM_KEY_REQUEST')

      return {
        messages: {
          ...state.messages,
          [conversationId]: newMessages
        }
      }
    })
  },

  startReceivedTimers: (conversationId, messageIds) => {
    if (messageIds.length === 0) return
    const wanted = new Set(messageIds)
    const now = Date.now()
    const changed: Message[] = []
    set((state) => {
      const list = state.messages[conversationId]
      if (!list) return state
      const next = list.map((m) => {
        if (!wanted.has(m.id)) return m
        if (!m.autoDelete || !m.expireTimer || m.expiresAt || m.isDeletedLocal) return m
        const updated = { ...m, expiresAt: new Date(now + m.expireTimer * 1000).toISOString() }
        changed.push(updated)
        return updated
      })
      return changed.length > 0
        ? { messages: { ...state.messages, [conversationId]: next } }
        : state
    })
    if (changed.length > 0) shadowVault.upsertMessages(changed).catch(captureAndLog)
  },

  expireMessage: (conversationId, messageId) => {
    flushIncomingBatch(conversationId)
    const messages = get().messages[conversationId] || []
    const target = messages.find((m) => m.id === messageId)
    const fileKey = target?.fileKey
    if (fileKey) {
      void Promise.all([
        import('@utils/blobCache').then((m) => m.deleteCachedBlobUrl(fileKey)),
        import('@lib/opfsStorage').then((m) => m.removeEncryptedFromOPFS(fileKey))
      ]).catch(captureAndLog)
    }
    if (target?.fileUrl?.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(target.fileUrl)
      } catch {}
    }
    shadowVault.deleteMessage(messageId).catch(captureAndLog)
    import('@utils/crypto').then((m) => m.deleteMessageKeySecurely(messageId)).catch(captureAndLog)

    const updatedMessages = messages.filter((m) => m.id !== messageId)
    set((state) => ({
      messages: { ...state.messages, [conversationId]: updatedMessages },
      selectedMessageIds: state.selectedMessageIds.filter((id) => id !== messageId)
    }))

    void (async () => {
      try {
        const m = await import('@store/conversation')
        const conv = m.useConversationStore
          .getState()
          .conversations.find((c) => c.id === conversationId)
        if (conv?.lastMessage?.id !== messageId) return
        const { pickPreviewLastMessage } = await import('@utils/messagePreview')
        const fallback = pickPreviewLastMessage(updatedMessages)
        m.useConversationStore.getState().forceConversationLastMessage(conversationId, fallback)
      } catch (e) {
        captureAndLog(e)
      }
    })()
  },

  removeMessage: (conversationId, messageId) => {
    flushIncomingBatch(conversationId)
    const messages = get().messages[conversationId] || []
    const messageToRemove = messages.find((m) => m.id === messageId)

    if (messageToRemove) {
      if (messageToRemove.isViewOnce) {
        void cleanupViewOnceLocalMedia(messageToRemove).catch(captureAndLog)
        void deleteViewOnceRemoteUpload(messageToRemove).catch(captureAndLog)
      }
      if (messageToRemove.fileUrl?.startsWith('blob:')) {
        URL.revokeObjectURL(messageToRemove.fileUrl)
      }
      shadowVault
        .upsertMessages([
          { ...messageToRemove, content: null, fileUrl: undefined, isDeletedLocal: true }
        ])
        .catch(captureAndLog)
    } else {
      shadowVault
        .upsertMessages([
          {
            id: messageId,
            conversationId,
            isDeletedLocal: true,
            createdAt: new Date().toISOString(),
            senderId: 'unknown'
          } as Message
        ])
        .catch(captureAndLog)
    }

    import('@utils/crypto').then((m) => m.deleteMessageKeySecurely(messageId)).catch(captureAndLog)
    void usePinnedMessagesStore.getState().unpin(conversationId, messageId).catch(captureAndLog)

    const updatedMessages = messages.map((m) => {
      if (m.id === messageId) {
        return {
          ...m,
          content: null,
          fileUrl: undefined,
          isDeletedLocal: true,
          reactions: [],
          poll: undefined
        }
      }
      if (m.reactions && m.reactions.some((r) => r.id === messageId)) {
        return {
          ...m,
          reactions: m.reactions.filter((r) => r.id !== messageId)
        }
      }
      return m
    })

    set((state) => ({
      messages: {
        ...state.messages,
        [conversationId]: updatedMessages
      }
    }))

    void (async () => {
      try {
        const m = await import('@store/conversation')
        const conv = m.useConversationStore
          .getState()
          .conversations.find((c) => c.id === conversationId)
        if (conv?.lastMessage?.id !== messageId) return
        const { pickPreviewLastMessage } = await import('@utils/messagePreview')
        const fallback = pickPreviewLastMessage(
          updatedMessages.filter((msg) => msg.id !== messageId)
        )
        m.useConversationStore.getState().forceConversationLastMessage(conversationId, fallback)
      } catch (e) {
        captureAndLog(e)
      }
    })()
  },

  updateMessage: (conversationId, messageId, updates) => {
    flushIncomingBatch(conversationId)
    set((state) => {
      const previousMsg = (state.messages[conversationId] || []).find((m) => m.id === messageId)
      let updatedMessages = (state.messages[conversationId] || []).map((m) =>
        m.id === messageId ? { ...m, ...updates } : m
      )
      const updatedMsg = updatedMessages.find((m) => m.id === messageId)

      if (updatedMsg) {
        let messageForPreview = updatedMsg
        const terminalViewOnce = updatedMsg.isViewOnce
          ? updatedMsg.isViewed
            ? ('opened' as const)
            : updatedMsg.viewOnceState
          : undefined
        if (terminalViewOnce) {
          const snapshot = { ...(previousMsg ?? updatedMsg) }
          const wasTerminal =
            previousMsg?.isViewOnce === true &&
            (previousMsg.isViewed === true || previousMsg.viewOnceState !== undefined)
          const erased = { ...updatedMsg, ...viewOnceErasedFields(terminalViewOnce) }
          if (!wasTerminal) {
            import('@utils/crypto')
              .then((m) => m.deleteMessageKeySecurely(messageId))
              .catch(captureAndLog)
            void cleanupViewOnceLocalMedia(snapshot).catch(captureAndLog)
            void deleteViewOnceRemoteUpload(snapshot).catch(captureAndLog)
          }
          shadowVault.upsertMessages([erased]).catch(captureAndLog)
          updatedMessages = updatedMessages.map((m) => (m.id === messageId ? erased : m))
          messageForPreview = erased
        } else {
          shadowVault.upsertMessages([updatedMsg])
        }

        import('@store/conversation')
          .then(async (m) => {
            const conv = m.useConversationStore
              .getState()
              .conversations.find((c) => c.id === conversationId)
            if (conv?.lastMessage?.id !== messageId) return

            const { isPreviewableMessage, pickPreviewLastMessage } =
              await import('@utils/messagePreview')
            if (isPreviewableMessage(messageForPreview)) {
              m.useConversationStore
                .getState()
                .updateConversationLastMessage(conversationId, messageForPreview)
              return
            }

            const remaining = updatedMessages.filter((msg) => msg.id !== messageId)
            const fallback = pickPreviewLastMessage(remaining)
            m.useConversationStore.getState().forceConversationLastMessage(conversationId, fallback)
          })
          .catch(captureAndLog)
      }
      return { messages: { ...state.messages, [conversationId]: updatedMessages } }
    })
  },

  markViewOnceOpenedByPeer: async (conversationId, messageId) => {
    const inState = get().messages[conversationId]?.find((m) => m.id === messageId)
    const target = inState ?? (await shadowVault.getMessage(messageId).catch(() => null))
    if (!target || target.conversationId !== conversationId || target.isViewOnce !== true) {
      return false
    }
    if (!isOwnSenderId(conversationId, target.senderId)) return false
    if (inState) {
      get().updateMessage(conversationId, messageId, viewOnceErasedFields('opened'))
      return true
    }
    const alreadyTerminal = target.isViewed === true || target.viewOnceState !== undefined
    const erased = { ...target, ...viewOnceErasedFields('opened') }
    if (!alreadyTerminal) {
      await cleanupViewOnceLocalMedia(target).catch(captureAndLog)
      await deleteViewOnceRemoteUpload(target).catch(captureAndLog)
      import('@utils/crypto')
        .then((m) => m.deleteMessageKeySecurely(messageId))
        .catch(captureAndLog)
    }
    await shadowVault.upsertMessages([erased]).catch(captureAndLog)
    const convModule = await import('@store/conversation')
    const conv = convModule.useConversationStore
      .getState()
      .conversations.find((c) => c.id === conversationId)
    if (conv?.lastMessage?.id === messageId) {
      convModule.useConversationStore
        .getState()
        .updateConversationLastMessage(conversationId, erased)
    }
    return true
  },

  openViewOnceMessage: (conversationId, messageId) => {
    const msg = get().messages[conversationId]?.find((m) => m.id === messageId)
    if (!msg || !msg.isViewOnce || msg.isViewed || msg.viewOnceState || msg.isDeletedLocal) return
    if (isViewOnceExpired(msg)) return
    if (isOwnSenderId(conversationId, msg.senderId)) return
    get().updateMessage(conversationId, messageId, viewOnceErasedFields('opened'))
    void import('@lib/mailboxDelivery')
      .then(({ sendSealedViewOnceOpened }) =>
        sendSealedViewOnceOpened(conversationId, messageId, String(msg.senderId ?? ''))
      )
      .catch((error: unknown) => {
        logger.warn('[ViewOnce] failed to report open:', error)
      })
  },

  expireViewOnceMessage: (conversationId, messageId) => {
    const msg = get().messages[conversationId]?.find((m) => m.id === messageId)
    if (!msg || !msg.isViewOnce || msg.isViewed || msg.viewOnceState || msg.isDeletedLocal) return
    if (!isViewOnceExpired(msg)) return
    get().updateMessage(conversationId, messageId, viewOnceErasedFields('expired'))
  },

  addLocalReaction: (
    conversationId,
    messageId,
    reaction: { id: string; emoji: string; userId: string; isMessage?: boolean }
  ) => (
    flushIncomingBatch(conversationId),
    set((state) => ({
      messages: {
        ...state.messages,
        [conversationId]: (state.messages[conversationId] || []).map((m) => {
          if (m.id === messageId) {
            const newReactions = [...(m.reactions || [])]
            if (!newReactions.some((r) => r.id === reaction.id)) {
              newReactions.push({ ...reaction, userId: asUserId(reaction.userId) })
            }
            const updated = { ...m, reactions: newReactions }
            persistReactionsToVault(updated)
            return updated
          }
          return m
        })
      }
    }))
  ),

  removeLocalReaction: (conversationId, messageId, reactionId) => (
    flushIncomingBatch(conversationId),
    set((state) => ({
      messages: {
        ...state.messages,
        [conversationId]: (state.messages[conversationId] || []).map((m) => {
          if (m.id !== messageId) return m
          const updated = {
            ...m,
            reactions: (m.reactions || []).filter((r) => r.id !== reactionId)
          }
          persistReactionsToVault(updated)
          return updated
        })
      }
    }))
  ),

  replaceOptimisticReaction: (conversationId, messageId, tempId, finalReaction) => (
    flushIncomingBatch(conversationId),
    set((state) => ({
      messages: {
        ...state.messages,
        [conversationId]: (state.messages[conversationId] || []).map((m) => {
          if (m.id === messageId) {
            const updated = {
              ...m,
              reactions: (m.reactions || []).map((r) =>
                r.id === tempId ? { ...finalReaction, userId: asUserId(finalReaction.userId) } : r
              )
            }
            persistReactionsToVault(updated)
            return updated
          }
          return m
        })
      }
    }))
  ),

  updateSenderDetails: (user) => {
    flushAllIncomingBatches()
    set((state) => {
      const newMessages = { ...state.messages }
      for (const convoId in newMessages) {
        const list = newMessages[convoId]
        if (list) {
          newMessages[convoId] = list.map((m) =>
            m.sender?.id === user.id
              ? { ...m, sender: { ...(m.sender || { id: user.id }), ...user } }
              : m
          ) as Message[]
        }
      }
      return { messages: newMessages }
    })
  },

  applyReceivedReceipts: (conversationId, messageIds, status) => {
    flushIncomingBatch(conversationId)
    const meId = useAuthStore.getState().user?.id
    let changed: Message[] = []
    set((state) => {
      const result = applyReceiptToMessages(state.messages[conversationId], {
        conversationId,
        messageIds,
        receipt: status,
        meId,
        onlyMine: true
      })
      if (!result) return state
      changed = result.changed
      return { messages: { ...state.messages, [conversationId]: result.messages } }
    })
    persistReceiptRows(changed)
    const known = new Set<string>((get().messages[conversationId] ?? []).map((m) => String(m.id)))
    for (const id of messageIds) {
      if (!known.has(id)) pendingReceipts[conversationId + ':' + id] = status
    }
  },

  markMessagesReadByMe: (conversationId, messageIds) => {
    flushIncomingBatch(conversationId)
    let changed: Message[] = []
    set((state) => {
      const result = applyReceiptToMessages(state.messages[conversationId], {
        conversationId,
        messageIds,
        receipt: 'READ',
        meId: undefined,
        onlyMine: false
      })
      if (!result) return state
      changed = result.changed
      return { messages: { ...state.messages, [conversationId]: result.messages } }
    })
    persistReceiptRows(changed)
  },

  clearMessagesForConversation: (conversationId, opts) => {
    discardIncomingBatch(conversationId)
    if (!opts?.preserveVault) {
      shadowVault.deleteConversationMessages(conversationId).catch(captureAndLog)
      void usePinnedMessagesStore.getState().clearConversation(conversationId).catch(captureAndLog)
      import('@utils/crypto')
        .then((m) => m.deleteConversationKeychain(conversationId))
        .catch(captureAndLog)
    }

    set((state) => {
      const newMessages = { ...state.messages }
      delete newMessages[conversationId]
      const newFailures = { ...state.vaultPersistFailures }
      delete newFailures[conversationId]
      return { messages: newMessages, vaultPersistFailures: newFailures }
    })
  },

  retrySendMessage: (message: Message) => {
    flushIncomingBatch(message.conversationId)
    const {
      conversationId,
      tempId,
      preview,
      content,
      fileUrl,
      fileName,
      fileType,
      fileSize,
      repliedToId
    } = message
    set((state) => ({
      messages: {
        ...state.messages,
        [conversationId]: state.messages[conversationId]?.filter((m) => m.tempId !== tempId) || []
      }
    }))
    get().sendMessage(
      conversationId,
      {
        content: message.poll ? (content ?? preview) : preview,
        fileUrl,
        fileName,
        fileType,
        fileSize,
        repliedToId
      },
      tempId,
      { whisper: message.isSilent === true }
    )
  },

  resendPendingMessages: () => {
    const state = get()
    Object.entries(state.messages).forEach(([_conversationId, messages]) => {
      messages
        .filter((m) => m.optimistic && !m.error)
        .forEach((m) => {
          get().retrySendMessage(m)
        })
    })
  },

  addSystemMessage: async (conversationId, content) => {
    flushIncomingBatch(conversationId)
    const systemMessage: Message = {
      id: asMessageId(`system_${Date.now()}_${Math.random().toString(36).substring(7)}`),
      type: 'SYSTEM',
      conversationId: asConversationId(conversationId),
      content,
      createdAt: new Date().toISOString(),
      senderId: asUserId('system'),
      reactions: []
    }

    const { shadowVault } = await import('@lib/shadowVaultDb')
    await shadowVault.upsertMessages([systemMessage])

    set((state) => ({
      messages: {
        ...state.messages,
        [conversationId]: [...(state.messages[conversationId] || []), systemMessage]
      }
    }))
  },

  addTimerNotice: async (conversationId, content) => {
    flushIncomingBatch(conversationId)
    const notice: Message = {
      id: asMessageId(`timer_${Date.now()}_${Math.random().toString(36).substring(7)}`),
      type: 'SYSTEM',
      isTimerNotice: true,
      conversationId: asConversationId(conversationId),
      content,
      createdAt: new Date().toISOString(),
      senderId: asUserId('system'),
      reactions: []
    }

    await shadowVault.upsertMessages([notice])

    set((state) => ({
      messages: {
        ...state.messages,
        [conversationId]: [...(state.messages[conversationId] || []), notice]
      }
    }))
  },

  addGroupSystemNotice: async (conversationId, eventId, content, options) => {
    flushIncomingBatch(conversationId)
    const id = asMessageId(`group_notice_${eventId}`)
    const current = get().messages[conversationId] || []
    if (current.some((m) => m.id === id)) return
    const notice: Message = {
      id,
      type: 'SYSTEM',
      isGroupNotice: true,
      conversationId: asConversationId(conversationId),
      content,
      createdAt: options?.createdAt ?? new Date().toISOString(),
      senderId: asUserId('system'),
      reactions: []
    }

    await shadowVault.upsertMessages([notice])

    set((state) => {
      const existing = state.messages[conversationId] || []
      if (existing.some((m) => m.id === id)) return state
      return {
        messages: {
          ...state.messages,
          [conversationId]: [...existing, notice]
        }
      }
    })
  },

  reDecryptPendingMessages: async (conversationId: string) => {
    flushIncomingBatch(conversationId)
    const state = get()
    const conversationMessages = state.messages[conversationId] || []

    const mainPending = conversationMessages.filter(
      (m) =>
        m.content === 'waiting_for_key' ||
        m.content === '[Requesting key to decrypt...]' ||
        m.content === '<Decryption Failed>' ||
        (m.content && m.content.includes('[Decryption Failed'))
    )

    const queuePending = state.pendingDecryptions.filter((m) => m.conversationId === conversationId)

    const pendingMessages = [...mainPending, ...queuePending]

    if (pendingMessages.length === 0) {
      return
    }

    const reDecryptedMessages: Message[] = []
    for (const msg of pendingMessages) {
      try {
        const decrypted = await decryptMessageObject(msg)
        if (decrypted) {
          const [enriched] = enrichMessagesWithSenderProfile(conversationId, [decrypted])
          if (enriched) reDecryptedMessages.push(enriched)
        }
      } catch (e) {
        logger.error(`[Re-Decrypt] Failed for msg ${msg.id}:`, e)
        reDecryptedMessages.push(msg)
      }
    }

    const processedIds = new Set(reDecryptedMessages.map((m) => m.id))
    set((state) => ({
      pendingDecryptions: state.pendingDecryptions.filter(
        (m) => m.conversationId !== conversationId || !processedIds.has(m.id)
      )
    }))

    const messageMap = new Map(conversationMessages.map((m) => [m.id, m]))
    reDecryptedMessages.forEach((m) => {
      if (
        m.content !== 'waiting_for_key' &&
        m.content !== '[Requesting key to decrypt...]' &&
        m.content !== '<Decryption Failed>' &&
        !(m.content && m.content.includes('[Decryption Failed'))
      ) {
        const payload = parseReaction(m.content)
        if (payload) {
          get().addLocalReaction(conversationId, payload.targetMessageId, {
            id: m.id,

            emoji: payload.emoji,
            userId: m.senderId,
            isMessage: true
          })
          messageMap.delete(m.id)
          return
        }
        messageMap.set(m.id, m)
      } else {
        messageMap.set(m.id, m)
      }
    })

    const newMessagesForConvo = Array.from(messageMap.values()).sort(compareMessagesByOrder)

    set({
      messages: {
        ...state.messages,
        [conversationId]: newMessagesForConvo
      }
    })

    const persisted = reDecryptedMessages.filter(
      (m) =>
        m.content !== 'waiting_for_key' &&
        m.content !== '[Requesting key to decrypt...]' &&
        m.content !== '<Decryption Failed>' &&
        !(m.content && m.content.includes('[Decryption Failed')) &&
        !m.error
    )
    if (persisted.length > 0) {
      shadowVault.upsertMessages(persisted).catch(captureAndLog)
    }
  },

  failPendingMessages: (conversationId: string, reason: string) => {
    flushIncomingBatch(conversationId)
    set((state) => {
      const conversationMessages = state.messages[conversationId]
      if (!conversationMessages) return state

      const newMessages = conversationMessages.map((m) => {
        if (
          m.content === 'waiting_for_key' ||
          m.content === '[Requesting group key...]' ||
          m.content === '[Requesting key to decrypt...]'
        ) {
          return { ...m, content: reason }
        }
        return m
      })

      return {
        messages: {
          ...state.messages,
          [conversationId]: newMessages
        }
      }
    })
  }
}))
