// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { transportClient } from './transportClient'
import { useMessageStore } from '../store/message'
import { useConversationStore } from '../store/conversation'
import { useAuthStore, isLogoutInProgress } from '../store/auth'
import { captureAndLog } from '@utils/feedback'
import { useConnectionStore } from '../store/connection'
import { isForceLogoutForThisDevice } from './forceLogout'
import { enqueueConversationJob } from './conversationQueue'
import { createLogger } from './logger'
import { markPerf } from './perfMarks'

const logger = createLogger('Socket')
import {
  deleteInboundEnvelope,
  listInboundEnvelopes,
  saveInboundEnvelope
} from './inboundEnvelopeCache'
import {
  RawServerMessageSchema,
  type RawServerMessage,
  type Message,
  type User,
  type BinaryPayload,
  type Conversation,
  asMessageId,
  asConversationId,
  asUserId
} from '@nyx/shared'

let isInitialized = false

export let syncCompleted = false
let syncInProgress = false
let syncFailureRetryTimer: ReturnType<typeof setTimeout> | null = null

let syncRetryTimer: ReturnType<typeof setTimeout> | null = null
let finalRetryAttempts = 0
const FINAL_RETRY_DELAYS_MS = [15_000, 30_000, 60_000]

function clearSyncRetryTimer() {
  if (syncRetryTimer) {
    clearTimeout(syncRetryTimer)
    syncRetryTimer = null
  }
  if (syncFailureRetryTimer) {
    clearTimeout(syncFailureRetryTimer)
    syncFailureRetryTimer = null
  }
}

let connectionLoginGeneration = 0
let inboundReplayInFlight: Promise<void> | null = null
export const INBOUND_REPLAY_INTERVAL_MS = 2 * 60_000

function isUndecryptedIncoming(message: Message): boolean {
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

let syncPollGeneration = 0
let syncFailureAttempts = 0
const MAX_SYNC_FAILURE_RETRIES = 3

export function resetSocketSyncForTests() {
  syncCompleted = false
  syncInProgress = false
  syncFailureAttempts = 0
  syncPollGeneration = 0
  inboundReplayInFlight = null
}

async function decodeInboundPayload(
  payload: BinaryPayload | RawServerMessage
): Promise<RawServerMessage | null> {
  try {
    if (payload instanceof Uint8Array) {
      const parsed = JSON.parse(new TextDecoder().decode(payload))
      return RawServerMessageSchema.parse(parsed)
    }
    return RawServerMessageSchema.parse(payload)
  } catch (error) {
    logger.error('[Socket] Failed to decode message:new payload', error)
    return null
  }
}

async function deliverInboundEnvelope(rawMsg: RawServerMessage): Promise<boolean> {
  const msgForStore = {
    ...rawMsg,
    id: asMessageId(rawMsg.id),
    conversationId: asConversationId(rawMsg.conversationId),
    senderId: asUserId(rawMsg.senderId),
    createdAt: rawMsg.createdAt,
    reactions: [] as Message['reactions'],
    sender: rawMsg.sender ? { ...rawMsg.sender, id: asUserId(rawMsg.sender.id) } : undefined,
    repliedToId: rawMsg.repliedToId ? asMessageId(rawMsg.repliedToId) : undefined
  } as Message

  const msg = await useMessageStore
    .getState()
    .addIncomingMessage(rawMsg.conversationId, msgForStore)
  if (!msg) return true
  if (isUndecryptedIncoming(msg)) return false
  useConversationStore.getState().updateConversationLastMessage(rawMsg.conversationId, msg)
  return true
}

async function processCachedInboundEnvelope(id: string, rawMsg: RawServerMessage): Promise<void> {
  try {
    const handled = await deliverInboundEnvelope(rawMsg)
    if (handled) await deleteInboundEnvelope(id).catch(captureAndLog)
  } catch (error) {
    logger.error('[Socket] Error handling message:new:', error)
  }
}

async function handleLiveInboundEnvelope(payload: BinaryPayload | RawServerMessage): Promise<void> {
  const rawMsg = await decodeInboundPayload(payload)
  if (!rawMsg) return
  try {
    await saveInboundEnvelope(String(rawMsg.id), rawMsg)
  } catch (error) {
    logger.warn('[Inbound] Failed to cache envelope before delivery:', error)
  }
  await processCachedInboundEnvelope(String(rawMsg.id), rawMsg)
}

export async function replayCachedInboundEnvelopes(): Promise<void> {
  if (inboundReplayInFlight) return inboundReplayInFlight
  inboundReplayInFlight = (async () => {
    const envelopes = await listInboundEnvelopes()
    for (const envelope of envelopes) {
      await processCachedInboundEnvelope(envelope.id, envelope.raw)
    }
  })()
    .catch((error) => {
      logger.warn('[Inbound] Cached envelope replay failed:', error)
    })
    .finally(() => {
      inboundReplayInFlight = null
    })
  return inboundReplayInFlight
}

export async function doSyncMessages() {
  if (syncCompleted) return
  if (syncInProgress) return
  clearSyncRetryTimer()
  syncInProgress = true
  try {
    const conversations = useConversationStore.getState().conversations
    if (conversations.length === 0) return

    const messageStore = useMessageStore.getState()
    const failed: string[] = []
    const pending = conversations.filter((conv) => !conv.id.startsWith('burner_'))
    const workerCount = Math.min(4, pending.length)
    const workers = Array.from({ length: workerCount }, async () => {
      while (pending.length > 0) {
        const conv = pending.shift()!
        try {
          await messageStore.loadMessagesForConversation(conv.id, { refreshRequest: false })
        } catch (convErr) {
          logger.error(`[Offline Sync] Failed to sync conversation ${conv.id}:`, convErr)
          failed.push(conv.id)
        }
      }
    })
    await Promise.all(workers)
    Promise.resolve(messageStore.processOfflineQueue()).catch((e) => {
      logger.error('[Offline Queue] Failed to process after sync:', e)
    })

    if (failed.length > 0) {
      logger.warn(
        `[Offline Sync] ${failed.length} conversation(s) failed to sync, scheduling one retry.`
      )
      if (syncFailureAttempts < MAX_SYNC_FAILURE_RETRIES) {
        syncFailureAttempts++
        if (!syncFailureRetryTimer) {
          syncFailureRetryTimer = setTimeout(() => {
            syncFailureRetryTimer = null
            if (!syncCompleted && !syncInProgress) void doSyncMessages()
          }, 5000)
        }
      } else {
        logger.warn(
          `[Offline Sync] Limit of ${MAX_SYNC_FAILURE_RETRIES} failed retries reached — waiting for the next reconnect.`
        )
      }
    } else {
      syncCompleted = true
    }
  } catch (e) {
    logger.error('[Offline Sync] Failed to sync messages on connect:', e)
  } finally {
    syncInProgress = false
  }
}

export function initSocketListeners() {
  if (isInitialized) return
  isInitialized = true

  useConversationStore.subscribe((state, prevState) => {
    if (!syncCompleted && state.conversations.length > 0 && prevState.conversations.length === 0) {
      doSyncMessages()
    }
  })

  transportClient.on('connect', () => {
    useConnectionStore.getState().setStatus('connected')

    syncCompleted = false
    clearSyncRetryTimer()
    finalRetryAttempts = 0
    syncFailureAttempts = 0
    const pollGeneration = ++syncPollGeneration
    connectionLoginGeneration = useAuthStore.getState().loginGeneration ?? 0

    let syncAttempts = 0
    const maxSyncAttempts = 8
    const pollSyncMessages = async () => {
      if (pollGeneration !== syncPollGeneration) return
      if (syncCompleted) return
      const conversations = useConversationStore.getState().conversations
      if (conversations.length === 0) {
        if (syncAttempts < maxSyncAttempts) {
          syncAttempts++
          setTimeout(pollSyncMessages, 500)
        } else if (finalRetryAttempts < FINAL_RETRY_DELAYS_MS.length) {
          const delay = FINAL_RETRY_DELAYS_MS[finalRetryAttempts]
          finalRetryAttempts++
          syncRetryTimer = setTimeout(() => {
            syncRetryTimer = null
            if (!syncCompleted) pollSyncMessages()
          }, delay)
        }
        return
      }
      await doSyncMessages()
    }
    setTimeout(pollSyncMessages, 300)
    void replayCachedInboundEnvelopes()
    void import('@lib/mailboxDelivery')
      .then(({ setMailboxWakeSender, refreshMailboxWakeSubscription }) => {
        setMailboxWakeSender((tags) => {
          if (!transportClient.connected) return
          transportClient.sendEvent('mailbox:subscribe', { tags })
        })
        void refreshMailboxWakeSubscription(true).catch(captureAndLog)
      })
      .catch(captureAndLog)
  })

  transportClient.on('connect_error', (message) => {
    logger.warn(`[Transport] Realtime is not authenticated: ${message}`)
    useConnectionStore.setState({ status: 'disconnected' })
  })

  transportClient.on('disconnect', (reason) => {
    useConnectionStore.getState().setStatus('disconnected')
    void import('@lib/mailboxDelivery')
      .then(({ setMailboxWakeSender }) => setMailboxWakeSender(undefined))
      .catch(() => {})

    syncPollGeneration++
    clearSyncRetryTimer()

    if (reason === 'Logged in on another device') {
      const { logout } = useAuthStore.getState()
      logout().then(() => {
        window.location.href = `/login?reason=kicked&msg=${encodeURIComponent(reason)}`
      })
    }
  })

  transportClient.on('message:new', (payload: BinaryPayload | RawServerMessage) => {
    void handleLiveInboundEnvelope(payload)
  })

  transportClient.on('mailbox:wake', () => {
    markPerf('mailbox:wake')
    void import('@lib/mailboxDelivery')
      .then(({ pollMailboxNow }) => pollMailboxNow())
      .catch(() => {})
  })

  transportClient.on('message:deleted', (data: { conversationId: string; id: string }) => {
    void enqueueConversationJob(data.conversationId, 'message:deleted', () =>
      useMessageStore
        .getState()
        .updateMessage(data.conversationId, data.id, { isDeletedLocal: true, content: null })
    )
  })

  transportClient.on(
    'message:deleted_remotely',
    (data: { conversationId: string; messageId: string; deletedBy?: string }) => {
      void enqueueConversationJob(data.conversationId, 'message:deleted_remotely', () =>
        useMessageStore.getState().updateMessage(data.conversationId, data.messageId, {
          isDeletedLocal: true,
          content: null
        })
      )
    }
  )

  transportClient.on(
    'message:deleted_batch',
    (data: { conversationId: string; messageIds: string[] }) => {
      if (!data?.conversationId || !Array.isArray(data.messageIds)) return
      void enqueueConversationJob(data.conversationId, 'message:deleted_batch', () => {
        const store = useMessageStore.getState()
        const loaded = new Map<string, { autoDelete?: boolean }>(
          (store.messages[data.conversationId] ?? []).map((m) => [String(m.id), m])
        )
        for (const messageId of data.messageIds) {
          if (typeof messageId !== 'string') continue
          if (loaded.get(messageId)?.autoDelete !== true) continue
          store.updateMessage(data.conversationId, messageId, {
            isDeletedLocal: true,
            content: null
          })
        }
      })
    }
  )

  transportClient.on('message:viewed', (data: { conversationId: string; messageId: string }) => {
    void enqueueConversationJob(data.conversationId, 'message:viewed', () =>
      useMessageStore.getState().updateMessage(data.conversationId, data.messageId, {
        isViewed: true,
        viewOnceState: 'opened'
      })
    )
  })

  transportClient.on(
    'receipt:batch',
    (data: { conversationId: string; id: string; ciphertext: string; createdAt: string }) => {
      if (!data?.conversationId || typeof data.ciphertext !== 'string') return
      const isGroup =
        useConversationStore
          .getState()
          .conversations.find((conversation) => conversation.id === data.conversationId)
          ?.isGroup === true
      void import('@lib/deliveryReceipts')
        .then((module) => module.applyIncomingReceipt(data, isGroup))
        .catch((error: unknown) => logger.warn('[Receipt] batch rejected:', error))
    }
  )

  transportClient.on('conversation:new', (conversation: Conversation) => {
    void Promise.resolve(useConversationStore.getState().addOrUpdateConversation(conversation))
      .then(() => import('@lib/mailboxDelivery'))
      .then(({ markMailboxActive, refreshMailboxWakeSubscription }) => {
        markMailboxActive()
        void refreshMailboxWakeSubscription().catch(captureAndLog)
      })
      .catch(captureAndLog)
    if (conversation.isGroup) {
      void import('@lib/groupInvites')
        .then(({ claimGroupInvites }) => claimGroupInvites())
        .catch((e) => logger.warn('[Invite] Claim from conversation:new failed:', e))
    } else if (conversation.participants?.length) {
      void import('@lib/contactStore')
        .then(({ seedContactsFromConversation }) => seedContactsFromConversation(conversation))
        .catch((e) => logger.warn('[ContactStore] Seed from conversation:new failed:', e))
    }
  })

  transportClient.on('conversation:updated', (data: Partial<Conversation> & { id: string }) => {
    useConversationStore.getState().updateConversation(data.id, data)
  })

  transportClient.on(
    'conversation:deleted',
    (data: { id: string; reason?: 'removed' | 'hidden' }) => {
      useConversationStore.getState().removeConversation(data.id, {
        preserveHistory: data.reason === 'removed'
      })
    }
  )

  transportClient.on(
    'conversation:participant_removed',
    (data: { conversationId: string; userId: string }) => {
      useConversationStore.getState().removeParticipant(data.conversationId, data.userId)
      useConversationStore.getState().markKeyRotationNeeded(data.conversationId, true)
    }
  )

  transportClient.on('group:participants_changed', (data: { conversationId: string }) => {
    void (async () => {
      const conversationId = data.conversationId
      const store = useConversationStore.getState()
      const previousIds = new Set(
        (store.conversations.find((c) => c.id === conversationId)?.participants ?? []).map((p) =>
          String(p.userId ?? p.id)
        )
      )
      store.markKeyRotationNeeded(conversationId, true)
      try {
        const { fetchConversationMetadata } = await import('@lib/conversationAuth')
        const serverConv = await fetchConversationMetadata<{ encryptedMetadata?: string }>(
          conversationId
        )
        if (serverConv?.encryptedMetadata) {
          await useConversationStore.getState().updateConversation(conversationId, {
            encryptedMetadata: serverConv.encryptedMetadata
          })
          const refreshed = useConversationStore
            .getState()
            .conversations.find((c) => c.id === conversationId)
          const added = (refreshed?.participants ?? [])
            .map((p) => String(p.userId ?? p.id))
            .filter((id) => id.length > 0 && !previousIds.has(id))
          if (added.length > 0) {
            const { sendOwnMailboxHandleToAddedMembers } = await import('@lib/groupMailboxRotation')
            await sendOwnMailboxHandleToAddedMembers(conversationId, added).catch((error) =>
              logger.warn('[Mailbox] Handle notice to added member failed:', error)
            )
          }
        }
      } catch (e) {
        logger.warn('[T1] Failed to refresh metadata after membership change:', e)
      }
    })()
  })

  transportClient.on('user:updated', (user: Partial<User>) => {
    useConversationStore.getState().updateParticipantDetails(user)
    useMessageStore.getState().updateSenderDetails(user)
  })

  transportClient.on(
    'force_logout',
    async (data: { jti?: string; deviceId?: string; reason?: string }) => {
      const auth = useAuthStore.getState()
      if (!auth.accessToken && !auth.user) return
      if (isLogoutInProgress()) return
      if ((auth.loginGeneration ?? 0) > connectionLoginGeneration) return
      const localDeviceId =
        typeof localStorage !== 'undefined' ? localStorage.getItem('deviceId') : null
      if (!isForceLogoutForThisDevice(data?.deviceId, localDeviceId)) {
        logger.info('[Auth] force_logout for another device ignored')
        return
      }
      const { logout } = auth
      await logout()
      window.location.href = '/login?reason=revoked'
    }
  )

  transportClient.on('auth:banned', async (data: { reason: string }) => {
    const { logout } = useAuthStore.getState()
    await logout()
    window.location.href = `/login?reason=banned&msg=${encodeURIComponent(data.reason)}`
  })

  transportClient.on(
    'session:new_key',
    (data: {
      conversationId: string
      sessionId?: string
      encryptedKey: string
      type?: 'GROUP_KEY' | 'SESSION_KEY'
      senderId?: string
      senderDeviceKey?: string
      senderSigningKeyV2?: string
    }) => {
      import('../utils/crypto')
        .then((m) => m.storeReceivedSessionKey(data))
        .then(() => {
          import('../store/keychain').then((m) => m.useKeychainStore.getState().keysUpdated())
        })
        .catch(captureAndLog)
    }
  )

  transportClient.on(
    'session:request_key',
    (data: {
      conversationId: string
      sessionId: string
      requesterId: string
      requesterPqPublicKey?: string
      requesterDeviceId?: string
    }) => {
      const { conversationId, sessionId, requesterId, requesterPqPublicKey } = data ?? {}
      if (
        typeof conversationId !== 'string' ||
        typeof sessionId !== 'string' ||
        typeof requesterId !== 'string'
      )
        return
      if (typeof requesterPqPublicKey !== 'string') {
        logger.warn('[Session] Key request without the requester PQ public key — skipped.')
        return
      }
      import('../utils/crypto').then((m) =>
        m
          .fulfillKeyRequest({ conversationId, sessionId, requesterId, requesterPqPublicKey })
          .catch(captureAndLog)
      )
    }
  )

  transportClient.on(
    'group:fulfill_key_request',
    (data: {
      conversationId: string
      requesterId: string
      requesterPqPublicKey?: string
      requesterDeviceId?: string
    }) => {
      import('../utils/crypto').then((m) => m.fulfillGroupKeyRequest(data).catch(captureAndLog))
    }
  )

  transportClient.on(
    'group:key_request_failed',
    (data: { conversationId: string; reason: string }) => {
      logger.error(`Group Key Request Failed for ${data.conversationId}:`, data.reason)
    }
  )

  transportClient.on(
    'session:request_key_failed',
    (data: { sessionId: string; targetId: string; reason: string }) => {
      logger.error(`Session Key Request Failed for ${data.sessionId}:`, data.reason)
    }
  )

  transportClient.on('burner:receive', async (payload: { roomId?: string; ciphertext: string }) => {
    const { useBurnerStore } = await import('../store/burner')
    const sessionIds = Object.keys(useBurnerStore.getState().activeSessions)
    let roomId = payload.roomId
    if (!roomId) {
      const onlySession = sessionIds.length === 1 ? sessionIds[0] : undefined
      if (onlySession === undefined) {
        logger.warn(
          `[Burner] Message without roomId & ${sessionIds.length} active sessions — dropped (ambiguous routing).`
        )
        return
      }
      roomId = onlySession
    }
    await useBurnerStore.getState().receiveMessage(roomId, payload.ciphertext)
  })

  transportClient.on('burner:terminated', async (payload: { roomId: string }) => {
    const { useBurnerStore } = await import('../store/burner')
    if (payload?.roomId) {
      useBurnerStore.getState().markRoomDestroyed(payload.roomId)
      useConversationStore.getState().removeConversation(payload.roomId)
    }
  })
}
