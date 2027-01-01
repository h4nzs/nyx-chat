// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { createWithEqualityFn } from 'zustand/traditional'
import { authFetch } from '@lib/api'
import {
  transportClient,
  emitSessionKeyRequest,
  fireGhostSync,
  emitMetadataUpdated
} from '@lib/transportClient'
import { useVerificationStore } from './verification'
import { useAuthStore, User } from './auth'

import type {
  ConversationId,
  MessageReceipt,
  RawServerMessage,
  Message,
  Participant,
  ConversationUi as Conversation,
  GroupMemberEntry
} from '@nyx/shared'
import {
  asUserId,
  DEFAULT_GROUP_PERMISSIONS,
  parseGroupMembers,
  getParticipantUserId
} from '@nyx/shared'
import toast from 'react-hot-toast'
import { captureAndLog } from '@utils/feedback'

import {
  encryptGroupMetadata,
  decryptGroupMetadata,
  generatePseudonymMap,
  getPseudonymMap
} from '@utils/crypto'
import { generateDeliveryTokenMap, findPseudonymInMap } from '@lib/groupPseudonyms'
import { compareMessagesByOrder } from '@utils/messageOrder'
import { isPreviewableMessage, pickPreviewLastMessage, withPreview } from '@utils/messagePreview'
import i18n from '../i18n'
import { apiErrorTranslator, formatApiError, hasApiErrorDetail } from '@lib/apiErrorText'
import { reportSandboxLimit } from '@lib/sandboxLimitNotice'
import { createLogger } from '../lib/logger'
import { markPerf, measurePerf } from '@lib/perfMarks'

const logger = createLogger('store/conversation')
export type { MessageReceipt, RawServerMessage, Message, Participant, Conversation }

function getToastErrorMessage(error: unknown, i18nKey: string, fallback: string): string {
  if (hasApiErrorDetail(error)) {
    return formatApiError(
      error,
      apiErrorTranslator((key, opts) => i18n.t(key, opts as Record<string, unknown> | undefined))
    )
  }
  return i18n.t(i18nKey, fallback)
}

const unreadCountedMessageIds = new Set<string>()
const UNREAD_WATERMARK_MAX = 500

function markUnreadCounted(messageId: string): void {
  if (unreadCountedMessageIds.size >= UNREAD_WATERMARK_MAX) {
    const oldest = unreadCountedMessageIds.values().next().value
    if (oldest !== undefined) unreadCountedMessageIds.delete(oldest)
  }
  unreadCountedMessageIds.add(messageId)
}

const sortConversations = (list: Conversation[], currentUserId: string | undefined) =>
  list.toSorted((a, b) => {
    const aIsPinned = a.participants.some((p) => p.id === currentUserId && p.isPinned)
    const bIsPinned = b.participants.some((p) => p.id === currentUserId && p.isPinned)

    if (aIsPinned && !bIsPinned) return -1
    if (!aIsPinned && bIsPinned) return 1

    const activity = (c: Conversation) => {
      const last = c.lastMessage
      const precise =
        typeof last?.sentAt === 'number'
          ? last.sentAt
          : new Date(last?.createdAt || c.updatedAt || 0).getTime()
      return Number.isFinite(precise) ? precise : 0
    }
    const diff = activity(b) - activity(a)
    if (diff !== 0) return diff
    return String(a.id).localeCompare(String(b.id))
  })

// A pin is local to this user on this device. Keep it when server data replaces the list.
const preserveMyPin = (
  participants: Participant[],
  existing: Conversation | undefined,
  meId: string | undefined
): Participant[] => {
  if (!meId) return participants
  const wasPinned = existing?.participants?.find((p) => p.id === meId)?.isPinned
  if (!wasPinned) return participants
  if (participants.some((p) => p.id === meId)) {
    return participants.map((p) => (p.id === meId && !p.isPinned ? { ...p, isPinned: true } : p))
  }
  return [
    ...participants,
    {
      id: asUserId(meId),
      name: '',
      username: '',
      role: 'MEMBER' as const,
      isPinned: true
    } as Participant
  ]
}

const PREVIEW_SCAN_LIMIT = 30

const pendingPreviews = new Map<string, Message>()
const PENDING_PREVIEW_MAX = 50

function rememberPendingPreview(conversationId: string, message: Message): void {
  if (pendingPreviews.size >= PENDING_PREVIEW_MAX && !pendingPreviews.has(conversationId)) {
    const oldest = pendingPreviews.keys().next().value
    if (oldest !== undefined) pendingPreviews.delete(oldest)
  }
  pendingPreviews.set(conversationId, withPreview(message))
}

function takePendingPreview(conversationId: string): Message | undefined {
  const pending = pendingPreviews.get(conversationId)
  if (pending) pendingPreviews.delete(conversationId)
  return pending
}

function applyLastMessagesToState(
  state: State,
  conversationId: string,
  messages: Message[]
): Partial<State> | State {
  const previewable = messages.filter(isPreviewableMessage)
  if (previewable.length === 0) return state
  const conversation = state.conversations.find((c) => c.id === conversationId)
  if (!conversation) {
    for (const message of previewable) rememberPendingPreview(conversationId, message)
    return state
  }

  const meId = useAuthStore.getState().user?.id
  const isViewingChat =
    typeof window !== 'undefined' &&
    window.location.pathname.includes(`/chat/${conversationId}`) &&
    document.visibilityState === 'visible'

  let lastMessage = conversation.lastMessage
  let unreadCount = conversation.unreadCount
  let changed = false
  for (const message of previewable) {
    const isMine = message.senderId === meId
    const isNewerOrSame = !lastMessage || compareMessagesByOrder(message, lastMessage) >= 0
    const incrementsUnread = !isMine && !isViewingChat
    if (incrementsUnread && unreadCountedMessageIds.has(message.id)) {
      if (isNewerOrSame) {
        lastMessage = withPreview(message)
        changed = true
      }
      continue
    }
    if (!isNewerOrSame) {
      if (incrementsUnread) {
        markUnreadCounted(message.id)
        unreadCount = (unreadCount || 0) + 1
        changed = true
      }
      continue
    }
    if (incrementsUnread) markUnreadCounted(message.id)
    lastMessage = withPreview(message)
    if (incrementsUnread) unreadCount = (unreadCount || 0) + 1
    changed = true
  }
  if (!changed) return state

  const updatedConversation = { ...conversation, lastMessage, unreadCount }
  const otherConversations = state.conversations.filter((c) => c.id !== conversationId)
  return {
    conversations: sortConversations([updatedConversation, ...otherConversations], meId)
  }
}

type State = {
  conversations: Conversation[]
  activeId: string | null
  isSidebarOpen: boolean
  error: string | null
  loading: boolean
  initialLoadCompleted: boolean
}

type Actions = {
  loadConversations: () => Promise<void>
  openConversation: (id: string | null) => void
  deleteConversation: (id: string) => Promise<void>
  deleteGroup: (id: string) => Promise<void>
  toggleSidebar: () => void
  startConversation: (
    peerId: string,
    optimisticProfile?: { name: string; username: string }
  ) => Promise<ConversationId>
  createGroup: (name: string, userIds: string[], avatarUrl?: string) => Promise<ConversationId>
  searchUsers: (query: string) => Promise<
    {
      id: string
      encryptedProfile?: string | null
      isVerified?: boolean
      pqPublicKey?: string | null
      signingKeyV2?: string | null
    }[]
  >
  addOrUpdateConversation: (conversation: Conversation) => void
  removeConversation: (conversationId: string, opts?: { preserveHistory?: boolean }) => void
  updateConversation: (conversationId: string, updates: Partial<Conversation>) => Promise<void>
  setConversationTimer: (
    conversationId: string,
    seconds: number | null,
    opts?: { broadcast?: boolean }
  ) => Promise<void>
  updateParticipantDetails: (user: Partial<User>) => void
  addParticipants: (
    conversationId: string,
    participants: Participant[],
    opts?: { deliveryTokens?: Record<string, string> }
  ) => void
  removeParticipant: (conversationId: string, userId: string) => void
  updateParticipantRole: (conversationId: string, userId: string, role: 'ADMIN' | 'MEMBER') => void
  syncParticipantsFromMetadata: (conversationId: string, members: GroupMemberEntry[]) => void
  updateConversationLastMessage: (conversationId: string, message: Message) => void
  updateConversationLastMessages: (conversationId: string, messages: Message[]) => void
  forceConversationLastMessage: (conversationId: string, message: Message | null) => void
  performHandshake: (conversationId: string) => Promise<void>
  markKeyRotationNeeded: (conversationId: string, needed: boolean) => void
  togglePinConversation: (conversationId: string) => Promise<void>
  resyncState: () => Promise<void>
  clearError: () => void
  reset: () => void
}

let resyncRunning: Promise<void> | null = null
let resyncQueued = false

const initialState: State = {
  conversations: [],
  activeId: null,
  isSidebarOpen: false,
  error: null,
  loading: false,
  initialLoadCompleted: false
}

export const useConversationStore = createWithEqualityFn<State & Actions>((set, get) => ({
  ...initialState,

  clearError: () => set({ error: null }),

  reset: () => {
    set(initialState)
  },

  markKeyRotationNeeded: (id, needed) =>
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === id ? { ...c, requiresKeyRotation: needed } : c
      )
    })),

  searchUsers: async (query) => {
    try {
      if (!query.trim()) return []

      const trimmedQuery = query.trim()
      const isAlreadyHash =
        /^[A-Za-z0-9_-]{43}$/.test(trimmedQuery) || /^[a-f0-9]{64}$/i.test(trimmedQuery)

      const searchQuery = isAlreadyHash
        ? trimmedQuery
        : await import('@lib/crypto-worker-proxy').then((m) => m.hashUsername(trimmedQuery))

      const { searchUsersByHash } = await import('@lib/userSearch')
      const users = await searchUsersByHash(searchQuery)
      return users
    } catch (error) {
      logger.error('Failed to search users', error)
      throw error
    }
  },

  resyncState: async () => {
    if (!get().initialLoadCompleted) {
      await get().loadConversations()
      return
    }
    if (resyncRunning) {
      resyncQueued = true
      return resyncRunning
    }
    resyncRunning = (async () => {
      do {
        resyncQueued = false
        await get().loadConversations()
      } while (resyncQueued)
    })().finally(() => {
      resyncRunning = null
    })
    await resyncRunning
  },

  loadConversations: async () => {
    markPerf('conversations:load:start')
    let shouldProceed = false
    set((state) => {
      if (state.loading) return state
      shouldProceed = true
      return { ...state, loading: true, error: null }
    })
    if (!shouldProceed) return

    try {
      const { shadowVault } = await import('@lib/shadowVaultDb')
      const {
        collectMyDeliveryTokens,
        getMyGroupToken,
        getMyDeliveryToken,
        hydrateBootstrapDeliveryTokens,
        hydrateGroupMailboxOverrides
      } = await import('@lib/groupPseudonyms')
      const { claimGroupInvites } = await import('@lib/groupInvites')
      const [, , , localConversations] = await Promise.all([
        hydrateBootstrapDeliveryTokens(),
        hydrateGroupMailboxOverrides(),
        claimGroupInvites().catch((error) => {
          logger.warn('[Invite] Claiming offline group invites failed:', error)
        }),
        shadowVault.getAllConversations()
      ])
      const localIds = localConversations.map((c) => c.id)

      let rawConversations: Conversation[] = []
      const myTokens = collectMyDeliveryTokens()
      if (myTokens.length > 0) {
        const { syncGroupMemberships } = await import('@lib/groupSync')
        const proofByToken: Record<string, string> = {}
        for (const conversation of get().conversations) {
          if (!conversation.isGroup || !getMyGroupToken(conversation.id)) continue
          const token = getMyDeliveryToken(conversation.id)
          if (token) proofByToken[String(token)] = conversation.id
        }
        const sync = await syncGroupMemberships(
          myTokens.map((t) => String(t)),
          {
            proofByToken
          }
        )
        rawConversations = Array.isArray(sync?.conversations) ? sync.conversations : []
        if (Array.isArray(sync?.memberships) && sync.memberships.length > 0) {
          const { rememberConversationEpochs } = await import('@lib/conversationAuth')
          await rememberConversationEpochs(sync.memberships)
        }
      }
      if (!Array.isArray(rawConversations)) throw new Error('Invalid data from server.')

      if (localIds.length === 0 && rawConversations.length > 0) {
        for (const conv of rawConversations) {
          await shadowVault.saveConversation({
            ...conv,
            participants: [],
            encryptionMode: 'SENDER_KEY' as const
          } as Conversation)
        }
      }

      const serverMap = new Map(rawConversations.map((c) => [c.id, c]))
      const mergedSource = localConversations.map((local) => {
        const server = serverMap.get(local.id)
        return { ...local, ...server, participants: local.participants, unreadCount: 0 }
      })
      for (const server of rawConversations) {
        if (!mergedSource.find((c) => c.id === server.id)) {
          mergedSource.push({ ...server, participants: [], unreadCount: 0 } as Conversation)
        }
      }

      const conversations = await Promise.all(
        mergedSource.map(async (c) => {
          const participants = c.participants || []

          let localLastMessage: Message | null = null
          try {
            const localMsg = await shadowVault.getLatestPreviewMessage(c.id, PREVIEW_SCAN_LIMIT)
            localLastMessage = localMsg ? pickPreviewLastMessage([localMsg]) : null
          } catch (_e) {}

          let lastMessage = c.lastMessage || null

          if (lastMessage) {
            const originalLastMsg = lastMessage
            try {
              const { decryptMessageObject } = await import('./message')
              const decryptedLastMsg = await decryptMessageObject(lastMessage)
              lastMessage = decryptedLastMsg || c.lastMessage || null
            } catch (_e) {
              if (originalLastMsg.sessionId)
                emitSessionKeyRequest(originalLastMsg.conversationId, originalLastMsg.sessionId)
              lastMessage = originalLastMsg
              lastMessage.content = '[Requesting key to decrypt...]'
            }
          }

          if (lastMessage && !isPreviewableMessage(lastMessage)) lastMessage = null

          let finalLastMessage = lastMessage
          if (
            localLastMessage &&
            (!lastMessage || compareMessagesByOrder(localLastMessage, lastMessage) > 0)
          ) {
            finalLastMessage = localLastMessage
          }

          if (finalLastMessage) {
            const messageSender = finalLastMessage.sender
            const pInfo = participants.find(
              (p) => getParticipantUserId(p) === finalLastMessage!.senderId
            )
            if (pInfo) {
              finalLastMessage.sender = {
                ...(messageSender || { id: finalLastMessage.senderId }),
                ...pInfo,
                ...(typeof messageSender?.encryptedProfile === 'string'
                  ? { encryptedProfile: messageSender.encryptedProfile }
                  : {})
              }
            }
            finalLastMessage = withPreview(finalLastMessage)
          }

          const { resolveGroupMetadata } = await import('@lib/groupMetadata')
          const decryptedMetadata = await resolveGroupMetadata(c, {
            decrypt: decryptGroupMetadata,
            save: async (conv) => {
              const { shadowVault } = await import('@lib/shadowVaultDb')
              await shadowVault.saveConversation(conv).catch(() => {})
            },
            cacheParticipants: (id, userIds) => {
              import('@lib/keychainDb').then((m) => m.saveCachedGroupParticipants(id, userIds))
            }
          })

          return {
            ...c,
            lastMessage: finalLastMessage,
            participants,
            decryptedMetadata
          }
        })
      )

      const existingConversations = get().conversations
      const reconciledConversations = await Promise.all(
        conversations.map(async (fetched) => {
          fetched.encryptionMode = fetched.isGroup ? 'SENDER_KEY' : 'SPQR'
          if (fetched.isGroup) {
            const existing = existingConversations.find((e) => e.id === fetched.id)
            if (existing) {
              const existingIds = existing.participants
                .map((p) => p.id)
                .sort()
                .join(',')
              const fetchedIds = fetched.participants
                .map((p) => p.id)
                .sort()
                .join(',')
              const rosterChanged = fetchedIds.length > 0 && existingIds !== fetchedIds
              if (rosterChanged) {
                fireGhostSync(fetched.id, 2000)
                return { ...fetched, requiresKeyRotation: true }
              }
              if (fetchedIds.length === 0) {
                fetched.participants = existing.participants
              }
            }
          }
          return fetched
        })
      )

      const liveById = new Map(get().conversations.map((c) => [c.id as string, c]))
      const mergedConversations = reconciledConversations.map((fetched) => {
        const pending = takePendingPreview(fetched.id)
        const live = liveById.get(fetched.id)
        let merged = fetched

        if (pending) {
          if (!merged.lastMessage || compareMessagesByOrder(pending, merged.lastMessage) > 0) {
            merged = { ...merged, lastMessage: pending }
          }
        }

        if (!live?.lastMessage || !isPreviewableMessage(live.lastMessage)) return merged
        if (
          merged.lastMessage &&
          compareMessagesByOrder(live.lastMessage, merged.lastMessage) <= 0
        ) {
          return merged
        }
        return {
          ...merged,
          lastMessage: live.lastMessage,
          unreadCount: live.unreadCount ?? merged.unreadCount
        }
      })

      set({
        conversations: sortConversations(mergedConversations, useAuthStore.getState().user?.id)
      })
      useVerificationStore.getState().loadInitialStatus(mergedConversations)

      for (const c of get().conversations) {
        if (c.isGroup) continue
        const messageSender = c.lastMessage?.sender
        const senderEp = messageSender?.encryptedProfile
        const senderId = messageSender?.id ?? c.lastMessage?.senderId
        if (typeof senderEp !== 'string' || senderEp.length === 0 || !senderId) continue
        const peer = c.participants.find((p) => getParticipantUserId(p) === String(senderId))
        if (!peer || peer.encryptedProfile === senderEp) continue
        useConversationStore
          .getState()
          .updateParticipantDetails({ id: asUserId(String(senderId)), encryptedProfile: senderEp })
      }

      void (async () => {
        try {
          const {
            seedContactsFromConversations,
            restoreContactsFromBundle,
            buildPeerParticipantsFromContacts
          } = await import('@lib/contactStore')
          const restored = await restoreContactsFromBundle()
          if (restored > 0)
            logger.info(`[ContactStore] ${restored} contacts restored from the server backup`)
          const currentConversations = useConversationStore.getState().conversations
          await seedContactsFromConversations(currentConversations)
          for (const c of currentConversations) {
            if (c.isGroup || (c.participants && c.participants.length > 0)) continue
            const peers = await buildPeerParticipantsFromContacts(c.id)
            if (peers.length > 0) {
              useConversationStore
                .getState()
                .updateConversation(c.id, { participants: peers as unknown as Participant[] })
            }
          }
        } catch (e) {
          logger.warn('[ContactStore] Contact warm/restore failed (non-fatal):', e)
        }
      })()

      import('@lib/groupPseudonyms')
        .then(async ({ hydrateMyAdminTokens }) => {
          await hydrateMyAdminTokens()
          const { resumePendingGroupRotations } = await import('@lib/groupEpochRotation')
          await resumePendingGroupRotations()
        })
        .catch(() => {})
    } catch (error) {
      logger.error('Failed to load conversations', error)
      set({ error: 'Failed to load conversations.' })
    } finally {
      markPerf('conversations:load:end')
      measurePerf('conversations:load', 'conversations:load:start', 'conversations:load:end')
      set({ loading: false, initialLoadCompleted: true })
    }
  },

  openConversation: (id: string | null) => {
    if (!id) {
      set({ activeId: null })
      return
    }
    set((state) => ({
      activeId: id,
      isSidebarOpen: false,
      conversations: state.conversations.map((c) => (c.id === id ? { ...c, unreadCount: 0 } : c))
    }))
  },

  deleteConversation: async (id) => {
    if (id.startsWith('burner_')) {
      set((state) => {
        const newConvos = state.conversations.filter((c) => c.id !== id)
        return {
          conversations: newConvos,
          activeId: state.activeId === id ? null : state.activeId,
          isSidebarOpen: state.activeId === id ? true : state.isSidebarOpen
        }
      })
      try {
        const { shadowVault } = await import('@lib/shadowVaultDb')
        await shadowVault.deleteConversation(id)
      } catch (e) {
        logger.error('Failed to delete burner conversation from local DB', e)
      }
      return
    }
    try {
      await authFetch(`/api/conversations/${id}`, { method: 'DELETE' })
      get().removeConversation(id)
    } catch (error: unknown) {
      logger.error('Failed to delete conversation:', error)
      toast.error(
        getToastErrorMessage(
          error,
          'errors:failed_to_delete_conversation',
          'Failed to delete conversation.'
        )
      )
    }
  },

  deleteGroup: async (id) => {
    const conversation = get().conversations.find((c) => c.id === id)
    const meId = useAuthStore.getState().user?.id
    const meta = conversation?.decryptedMetadata as
      | { participants?: string[]; members?: GroupMemberEntry[]; authSecret?: string }
      | undefined
    const others = new Set<string>()
    for (const participant of conversation?.participants ?? []) {
      const uid = String(getParticipantUserId(participant))
      if (uid !== meId) others.add(uid)
    }
    for (const uid of meta?.participants ?? []) if (uid !== meId) others.add(uid)
    for (const member of meta?.members ?? []) {
      if (member.userId !== meId) others.add(member.userId)
    }
    const showError = (error: unknown) => {
      logger.error('Failed to delete group:', error)
      toast.error(
        getToastErrorMessage(
          error,
          'errors:only_the_group_creator_can_delete_the_gr',
          'Only the group creator can delete the group.'
        )
      )
    }
    if (others.size > 0) {
      showError(new Error('GROUP_MEMBERS_REMAIN'))
      return
    }
    try {
      const { getMyAdminToken } = await import('@lib/groupPseudonyms')
      const groupToken = meta?.authSecret
      const adminToken = getMyAdminToken(id)
      if (!groupToken || !adminToken) throw new Error('GROUP_DELETE_CREDENTIALS_UNAVAILABLE')
      await authFetch(`/api/conversations/${id}/leave`, {
        method: 'DELETE',
        headers: { 'X-Group-Token': groupToken },
        body: JSON.stringify({ targetRecipients: [] })
      })
      await authFetch(`/api/conversations/${id}/group`, {
        method: 'DELETE',
        headers: { 'X-Group-Token': groupToken, 'X-Admin-Token': adminToken }
      })
      get().removeConversation(id)
    } catch (error: unknown) {
      showError(error)
    }
  },

  toggleSidebar: () => set((s) => ({ isSidebarOpen: !s.isSidebarOpen })),

  startConversation: async (
    peerId: string,
    optimisticProfile?: { name: string; username: string }
  ): Promise<ConversationId> => {
    const { user } = useAuthStore.getState()
    if (!user) {
      throw new Error('Cannot start a conversation: user is not authenticated.')
    }

    try {
      type InitialSession = {
        sessionId: string
        initialKeysPerDevice: Record<string, string>
        initiatorCiphertextsPerDevice: Record<string, string>
      }
      let initialSession: InitialSession | undefined
      let localSession: { sessionId: string; sessionKey: Uint8Array } | undefined
      let mailboxTokens: Record<string, string> | undefined
      let peerPqPublicKey: string | undefined
      try {
        const { buildInitialSessionForConversation } = await import('@utils/crypto')
        const built = await buildInitialSessionForConversation([peerId])
        peerPqPublicKey = built.pqPublicKeysByUser?.[peerId]
        if (Object.keys(built.initialKeysPerDevice).length > 0) {
          initialSession = {
            sessionId: built.sessionId,
            initialKeysPerDevice: built.initialKeysPerDevice,
            initiatorCiphertextsPerDevice: built.initiatorCiphertextsPerDevice
          }
          localSession = { sessionId: built.sessionId, sessionKey: built.sessionKey }
          const { deriveDirectMailboxTokenMap } = await import('@lib/directMailbox')
          mailboxTokens = await deriveDirectMailboxTokenMap(built.sessionKey, [user.id, peerId])
        }
      } catch (e) {
        logger.warn('[Session] Initial session key cannot be prepared:', e)
      }

      const conv = await authFetch<Conversation>('/api/conversations', {
        method: 'POST',
        body: JSON.stringify({
          userIds: [peerId],
          isGroup: false,
          initialSession,
          ...(mailboxTokens ? { mailboxTokens } : {})
        })
      })

      if (localSession) {
        try {
          const { storeSessionKeySecurely } = await import('@utils/crypto')
          await storeSessionKeySecurely(conv.id, localSession.sessionId, localSession.sessionKey)
          const { storeDirectMailboxSeed } = await import('@lib/directMailbox')
          await storeDirectMailboxSeed(conv.id, localSession.sessionKey)
        } catch (e) {
          logger.warn('[Session] Failed to save the initial session key locally:', e)
        }
      }

      conv.participants = [
        { id: asUserId(user.id), name: '', username: '', role: 'MEMBER' as const },
        {
          id: asUserId(peerId),
          name: optimisticProfile?.name || '',
          username: optimisticProfile?.username || '',
          ...(peerPqPublicKey ? { pqPublicKey: peerPqPublicKey } : {}),
          role: 'MEMBER' as const
        }
      ]

      get().addOrUpdateConversation({ ...conv, encryptionMode: 'SPQR' })
      set({ activeId: conv.id, isSidebarOpen: false })
      return conv.id
    } catch (error: unknown) {
      logger.error('Failed to start conversation:', error)
      reportSandboxLimit(error)
      throw error
    }
  },

  createGroup: async (
    name: string,
    userIds: string[],
    avatarUrl?: string
  ): Promise<ConversationId> => {
    const { user } = useAuthStore.getState()
    if (!user) throw new Error('Not authenticated')

    let conv: Conversation | null = null

    try {
      const deliveryTokens = await generateDeliveryTokenMap(
        Array.from(new Set([...userIds, user.id]))
      )
      const { generateAdminCapabilityToken, hashAdminCapabilityToken, storeMyAdminToken } =
        await import('@lib/groupPseudonyms')
      const adminToken = await generateAdminCapabilityToken()
      const adminSecretHash = await hashAdminCapabilityToken(adminToken)
      const createRes = await authFetch<Conversation & { authSecret: string }>(
        '/api/conversations',
        {
          method: 'POST',
          body: JSON.stringify({
            userIds,
            isGroup: true,
            encryptedMetadata: null,
            deliveryTokens,
            adminSecretHash
          })
        }
      )
      conv = createRes
      const authSecret = createRes.authSecret

      const constructedParticipants = userIds.map((id) => ({
        id,
        name: '',
        role: 'MEMBER' as const
      })) as Participant[]
      get().addOrUpdateConversation({
        ...conv,
        participants: constructedParticipants
      } as Conversation)

      const allParticipantIds = Array.from(new Set([user.id, ...userIds]))
      const pseudonymMap = await generatePseudonymMap(allParticipantIds)
      const myPseudonym = findPseudonymInMap(pseudonymMap, user.id)
      const deliveryTokenMap = deliveryTokens
      const members: GroupMemberEntry[] = [
        { userId: user.id, role: 'OWNER', joinedAtGeneration: 1 },
        ...userIds
          .filter((uid) => uid !== user.id)
          .map((uid) => ({ userId: uid, role: 'MEMBER' as const, joinedAtGeneration: 1 }))
      ]
      const encryptedMetadata = await encryptGroupMetadata(
        {
          title: name,
          avatarUrl,
          participants: allParticipantIds,
          authSecret,
          v: 3,
          generation: 1,
          pseudonymMap,
          deliveryTokenMap,
          members,
          permissions: DEFAULT_GROUP_PERMISSIONS
        } as Parameters<typeof encryptGroupMetadata>[0],
        conv.id,
        { pseudonym: myPseudonym }
      )

      await authFetch(`/api/conversations/${conv.id}/details`, {
        method: 'PUT',
        headers: {
          'X-Group-Token': authSecret,
          'X-Admin-Token': adminToken
        },
        body: JSON.stringify({ encryptedMetadata })
      })

      const myId = useAuthStore.getState().user?.id
      if (myId) {
        const notifyTargets = userIds.filter((uid) => uid !== myId)
        if (notifyTargets.length > 0) {
          emitMetadataUpdated(conv.id, encryptedMetadata, notifyTargets, myPseudonym, adminToken)
        }
      }

      const updatedConv: Conversation = {
        ...conv,
        participants: constructedParticipants as Participant[],
        decryptedMetadata: {
          title: name,
          avatarUrl,
          participants: allParticipantIds,
          authSecret,
          v: 3 as const,
          generation: 1,
          pseudonymMap,
          deliveryTokenMap,
          members,
          permissions: DEFAULT_GROUP_PERMISSIONS
        },
        encryptedMetadata
      }

      get().addOrUpdateConversation(updatedConv)
      storeMyAdminToken(conv.id, adminToken)
      set({ activeId: conv.id, isSidebarOpen: false })

      return conv.id
    } catch (e) {
      if (conv) {
        logger.error('Create group failed during setup. Rolling back...', e)
        try {
          await authFetch(`/api/conversations/${conv!.id}`, { method: 'DELETE' })
        } catch (rollbackError) {
          logger.error('Rollback failed', rollbackError)
        }
      }
      throw e
    }
  },

  addOrUpdateConversation: async (conversation) => {
    let decryptedMetadata = conversation.decryptedMetadata

    if (!decryptedMetadata && conversation.isGroup && conversation.encryptedMetadata) {
      const existing = useConversationStore
        .getState()
        .conversations.find((c) => c.id === conversation.id)
      if (
        existing?.decryptedMetadata &&
        existing.encryptedMetadata === conversation.encryptedMetadata
      ) {
        decryptedMetadata = existing.decryptedMetadata
        const metaParticipants = (decryptedMetadata as { participants?: string[] }).participants
        if (
          Array.isArray(metaParticipants) &&
          metaParticipants.length > 0 &&
          (!conversation.participants || conversation.participants.length === 0)
        ) {
          const currentUser = useAuthStore.getState().user
          conversation.participants = metaParticipants.map((pid: string) => ({
            id: pid,
            name: pid === currentUser?.id ? currentUser.name || '' : '',
            role: 'MEMBER' as const
          })) as Participant[]
        }
      } else {
        try {
          const dec = await decryptGroupMetadata(
            String(conversation.encryptedMetadata),
            conversation.id
          )
          if (dec) {
            const { isAuthorizedGroupMetadataUpdate } = await import('@lib/groupPermissions')
            const signerId = (dec as { __signerUserId?: string }).__signerUserId
            if (
              existing?.decryptedMetadata &&
              !isAuthorizedGroupMetadataUpdate(existing.decryptedMetadata, dec, signerId)
            ) {
              logger.warn('[Group] Ignored an unauthorized metadata update')
            } else {
              decryptedMetadata = dec
              const metaParticipants = (dec as { participants?: string[] }).participants
              if (
                Array.isArray(metaParticipants) &&
                metaParticipants.length > 0 &&
                (!conversation.participants || conversation.participants.length === 0)
              ) {
                const currentUser = useAuthStore.getState().user
                conversation.participants = metaParticipants.map((id: string) => ({
                  id,
                  name: id === currentUser?.id ? currentUser.name || '' : '',
                  role: 'MEMBER' as const
                })) as Participant[]
                import('@lib/keychainDb').then((m) =>
                  m.saveCachedGroupParticipants(conversation.id, metaParticipants)
                )
              }
              void import('@lib/groupProfileKeys')
                .then(({ applyGroupProfileKeys }) =>
                  applyGroupProfileKeys(conversation.id, (dec as { members?: unknown }).members)
                )
                .catch(() => {})
              import('@store/message').then(({ useMessageStore }) => {
                useMessageStore.getState().reDecryptPendingMessages(conversation.id)
              })
            }
          }
        } catch (e) {
          logger.warn('Failed to decrypt metadata for conversation', e)
        }
      }
    }

    const pendingPreview = takePendingPreview(conversation.id)

    set((state) => {
      const existing = state.conversations.find((c) => c.id === conversation.id)
      let updatedConv: Conversation
      if (existing) {
        const keepExistingBlob =
          !decryptedMetadata &&
          !!existing.decryptedMetadata &&
          !!conversation.encryptedMetadata &&
          conversation.encryptedMetadata !== existing.encryptedMetadata
        const incomingLast =
          conversation.lastMessage && isPreviewableMessage(conversation.lastMessage)
            ? conversation.lastMessage
            : null
        const keepLast =
          pendingPreview &&
          (!existing.lastMessage ||
            compareMessagesByOrder(pendingPreview, existing.lastMessage) > 0)
            ? pendingPreview
            : existing.lastMessage

        updatedConv = {
          ...existing,
          encryptedMetadata: keepExistingBlob
            ? existing.encryptedMetadata
            : conversation.encryptedMetadata,
          decryptedMetadata: decryptedMetadata || existing.decryptedMetadata,
          isGroup: conversation.isGroup,
          participants: preserveMyPin(
            conversation.participants,
            existing,
            useAuthStore.getState().user?.id
          ),
          lastMessage: incomingLast || keepLast,
          updatedAt: conversation.updatedAt,
          unreadCount: conversation.unreadCount ?? existing.unreadCount
        } as Conversation

        import('@lib/shadowVaultDb').then((m) => m.shadowVault.saveConversation(updatedConv))

        return {
          conversations: sortConversations(
            state.conversations.map((c) => (c.id === conversation.id ? updatedConv : c)),
            useAuthStore.getState().user?.id
          )
        }
      } else {
        const incomingLast =
          conversation.lastMessage && isPreviewableMessage(conversation.lastMessage)
            ? conversation.lastMessage
            : null
        updatedConv = {
          ...conversation,
          decryptedMetadata,
          lastMessage: incomingLast || pendingPreview || null
        } as Conversation

        import('@lib/shadowVaultDb').then((m) => m.shadowVault.saveConversation(updatedConv))

        return {
          conversations: sortConversations(
            [updatedConv, ...state.conversations],
            useAuthStore.getState().user?.id
          )
        }
      }
    })

    if (conversation.isGroup) {
      void import('@lib/contactStore')
        .then(({ seedContactsFromConversations }) => seedContactsFromConversations([conversation]))
        .catch(captureAndLog)
    }

    if (conversation.isGroup && decryptedMetadata) {
      void import('@lib/groupProfileKeys')
        .then(({ applyGroupProfileKeys }) =>
          applyGroupProfileKeys(
            conversation.id,
            (decryptedMetadata as { members?: unknown }).members
          )
        )
        .catch(() => {})
    }
  },

  removeConversation: (conversationId, opts) => {
    const preserveHistory = opts?.preserveHistory === true
    void import('./pinnedMessages')
      .then((m) => m.usePinnedMessagesStore.getState().clearConversation(conversationId))
      .catch(() => {})
    ;(async () => {
      const { useMessageStore } = await import('./message')
      useMessageStore
        .getState()
        .clearMessagesForConversation(conversationId, { preserveVault: preserveHistory })
      const { shadowVault } = await import('@lib/shadowVaultDb')
      if (preserveHistory) {
        await shadowVault.forgetConversation(conversationId)
      } else {
        await shadowVault.deleteConversation(conversationId)
      }
    })()

    set((state) => {
      const wasActive = state.activeId === conversationId
      if (wasActive) {
        return {
          conversations: state.conversations.filter((c) => c.id !== conversationId),
          activeId: null,
          isSidebarOpen: true
        }
      }
      return { conversations: state.conversations.filter((c) => c.id !== conversationId) }
    })
  },

  setConversationTimer: async (id, seconds, opts) => {
    const existing = get().conversations.find((c) => c.id === id)
    const next = seconds ?? null
    if (opts?.broadcast !== false && existing?.isGroup) {
      const { amIGroupAdmin } = await import('@lib/groupPseudonyms')
      if (!amIGroupAdmin(id)) return
    }
    if (existing && (existing.expireTimer ?? null) === next) return
    await get().updateConversation(id, { expireTimer: next })
    if (opts?.broadcast === false) return
    void import('@lib/disappearingMessages')
      .then((m) => m.notifyTimerChange(id, next))
      .catch(captureAndLog)
    const { useMessageStore } = await import('./message')
    await useMessageStore
      .getState()
      .sendMessage(
        id,
        { content: JSON.stringify({ type: 'TIMER', expireTimer: next ?? 0 }) },
        undefined,
        { control: true }
      )
  },

  updateConversation: async (id, data) => {
    let decryptedMetadata = undefined
    if (data.encryptedMetadata) {
      const existing = get().conversations.find((c) => c.id === id)
      const pseudoMap = getPseudonymMap(id)
      const existingById = new Map<string, Participant>()
      for (const participant of existing?.participants ?? []) {
        const legacyId = String(participant.id)
        existingById.set(String(getParticipantUserId(participant)), participant)
        existingById.set(legacyId, participant)
        const mappedId = pseudoMap?.[legacyId]
        if (mappedId) existingById.set(mappedId, participant)
      }
      if (existing?.decryptedMetadata && existing.encryptedMetadata === data.encryptedMetadata) {
        decryptedMetadata = existing.decryptedMetadata
        if (
          Array.isArray((decryptedMetadata as { participants?: string[] }).participants) &&
          (decryptedMetadata as { participants?: string[] }).participants!.length > 0
        ) {
          data.participants = (decryptedMetadata as { participants?: string[] }).participants!.map(
            (pid: string) => {
              const old = existingById.get(pid)
              return {
                ...old,
                id: old?.id ?? asUserId(pid),
                name:
                  old?.name ||
                  (pid === useAuthStore.getState().user?.id
                    ? useAuthStore.getState().user?.name || ''
                    : ''),
                role: old?.role ?? ('MEMBER' as const)
              } as Participant
            }
          )
        }
      } else {
        try {
          const dec = await decryptGroupMetadata(data.encryptedMetadata, id)
          if (dec) {
            const { isAuthorizedGroupMetadataUpdate } = await import('@lib/groupPermissions')
            const signerId = (dec as { __signerUserId?: string }).__signerUserId
            if (
              existing?.decryptedMetadata &&
              !isAuthorizedGroupMetadataUpdate(existing.decryptedMetadata, dec, signerId)
            ) {
              logger.warn('[Group] Ignored an unauthorized metadata update')
            } else {
              decryptedMetadata = dec
              import('@store/message')
                .then(({ useMessageStore }) => {
                  setTimeout(() => useMessageStore.getState().reDecryptPendingMessages(id), 150)
                })
                .catch(() => {})
              const metaParticipants = (dec as { participants?: string[] }).participants
              if (Array.isArray(metaParticipants) && metaParticipants.length > 0) {
                const currentUser = useAuthStore.getState().user
                data.participants = metaParticipants.map((pid: string) => {
                  const old = existingById.get(pid)
                  return {
                    ...old,
                    id: old?.id ?? asUserId(pid),
                    name: old?.name || (pid === currentUser?.id ? currentUser.name || '' : ''),
                    role: old?.role ?? ('MEMBER' as const)
                  } as Participant
                })
                import('@lib/keychainDb').then((m) =>
                  m.saveCachedGroupParticipants(id, metaParticipants)
                )
              }
              void import('@lib/groupProfileKeys')
                .then(({ applyGroupProfileKeys }) =>
                  applyGroupProfileKeys(id, (dec as { members?: unknown }).members)
                )
                .catch(() => {})
              if (get().activeId === id) {
                import('@store/message').then(({ useMessageStore }) => {
                  void useMessageStore.getState().loadMessagesForConversation(id)
                })
              }
            }
          } else {
            logger.warn('Failed to decrypt metadata')
          }
        } catch (e) {
          logger.warn('Failed to decrypt updated metadata', e)
        }
      }
    }

    const meId = useAuthStore.getState().user?.id
    const existingForPin = get().conversations.find((c) => c.id === id)
    if (data.participants) {
      data.participants = preserveMyPin(data.participants, existingForPin, meId)
    }

    set((state) => {
      const oldConvForBlob = state.conversations.find((c) => c.id === id)
      const keepBlob =
        !decryptedMetadata &&
        !!oldConvForBlob?.decryptedMetadata &&
        !!data.encryptedMetadata &&
        data.encryptedMetadata !== oldConvForBlob.encryptedMetadata
      const patch = keepBlob
        ? { ...data, encryptedMetadata: oldConvForBlob.encryptedMetadata }
        : data
      return {
        conversations: state.conversations.map((c) =>
          c.id === id
            ? {
                ...c,
                ...patch,
                decryptedMetadata: decryptedMetadata || c.decryptedMetadata
              }
            : c
        )
      }
    })
    const updated = get().conversations.find((c) => c.id === id)
    if (updated) {
      import('@lib/shadowVaultDb').then((m) => m.shadowVault.saveConversation(updated))
      if (updated.isGroup) {
        void import('@lib/contactStore')
          .then(({ seedContactsFromConversations }) => seedContactsFromConversations([updated]))
          .catch(captureAndLog)
      }
    }
  },

  updateParticipantDetails: (user) => {
    const { role, ...userDetails } = user
    const targetId = typeof user.id === 'string' && user.id.length > 0 ? String(user.id) : null
    if (!targetId) return

    const matchesParticipant = (c: Conversation, p: Participant): boolean => {
      if (String(getParticipantUserId(p)) === targetId) return true
      if (String(p.id) === targetId) return true
      const pseudoMap = getPseudonymMap(c.id)
      return !!pseudoMap && String(p.id) !== targetId && pseudoMap[String(p.id)] === targetId
    }

    const affectedConvoIds: string[] = []
    const updatedConversations: Conversation[] = []

    const nextConversations = get().conversations.map((c) => {
      const existingParticipant = c.participants.find((p) => matchesParticipant(c, p))
      if (!existingParticipant) return c

      const hasCryptoChanged =
        (userDetails.pqPublicKey !== undefined &&
          userDetails.pqPublicKey !== existingParticipant.pqPublicKey) ||
        (userDetails.devices !== undefined &&
          JSON.stringify(userDetails.devices) !== JSON.stringify(existingParticipant.devices)) ||
        (role !== undefined && role !== existingParticipant.role)

      if (hasCryptoChanged) {
        affectedConvoIds.push(c.id)
        import('@utils/crypto').then((m) => m.forceRotateGroupSenderKey(c.id).catch(captureAndLog))
      }

      let participantChanged = false
      const participants = c.participants.map((p) => {
        if (!matchesParticipant(c, p)) return p

        const updatedParticipant = { ...p, ...userDetails }
        if (String(p.id) !== targetId) updatedParticipant.id = p.id
        if (role === 'ADMIN' || role === 'MEMBER' || role === 'admin' || role === 'member') {
          updatedParticipant.role = role
        }
        if (JSON.stringify(updatedParticipant) !== JSON.stringify(p)) participantChanged = true
        return updatedParticipant
      })

      if (!participantChanged && !hasCryptoChanged) return c

      const updatedConversation: Conversation = {
        ...c,
        requiresKeyRotation: affectedConvoIds.includes(c.id) ? true : c.requiresKeyRotation,
        participants
      }
      updatedConversations.push(updatedConversation)
      return updatedConversation
    })

    set({ conversations: nextConversations })

    if (updatedConversations.length > 0) {
      void import('@lib/shadowVaultDb')
        .then(({ shadowVault }) =>
          Promise.all(updatedConversations.map((c) => shadowVault.saveConversation(c)))
        )
        .catch(captureAndLog)
    }
    const encryptedProfile =
      typeof userDetails.encryptedProfile === 'string' && userDetails.encryptedProfile.length > 0
        ? userDetails.encryptedProfile
        : undefined
    if (updatedConversations.length > 0 && encryptedProfile) {
      void import('./profile')
        .then(({ useProfileStore }) =>
          useProfileStore.getState().decryptAndCache(targetId, encryptedProfile)
        )
        .catch(captureAndLog)
    }
    const devices = Array.isArray(userDetails.devices)
      ? (userDetails.devices as Array<{ pqPublicKey?: unknown }>)
      : []
    const devicePqKey = devices.find(
      (device) => typeof device.pqPublicKey === 'string'
    )?.pqPublicKey
    const pqPublicKey =
      typeof userDetails.pqPublicKey === 'string' && userDetails.pqPublicKey
        ? userDetails.pqPublicKey
        : typeof devicePqKey === 'string' && devicePqKey
          ? devicePqKey
          : undefined
    if (
      updatedConversations.length > 0 &&
      targetId !== useAuthStore.getState().user?.id &&
      (encryptedProfile || pqPublicKey)
    ) {
      void import('@lib/contactStore')
        .then(({ upsertContact }) =>
          upsertContact({
            userId: targetId,
            ...(encryptedProfile ? { encryptedProfile } : {}),
            ...(pqPublicKey ? { pqPublicKey } : {})
          })
        )
        .catch(captureAndLog)
    }
  },

  addParticipants: (conversationId, newParticipants, opts) => {
    set((state) => ({
      conversations: state.conversations.map((c) => {
        if (c.id === conversationId) {
          const merged = [...c.participants, ...newParticipants]

          const uniqueMap = new Map<string, Participant>()
          merged.forEach((p) => {
            if (p && p.id) uniqueMap.set(p.id, p)
          })

          let decryptedMetadata = c.decryptedMetadata
          const meta = decryptedMetadata as
            | {
                v?: number
                generation?: number
                participants?: string[]
                members?: GroupMemberEntry[]
                deliveryTokenMap?: Record<string, string>
              }
            | undefined
          if (meta) {
            let nextMeta = meta
            if (meta.v === 3) {
              const known = new Set((meta.members ?? []).map((m) => m.userId))
              const additions = newParticipants.filter((p) => !known.has(p.id as string))
              if (additions.length > 0) {
                nextMeta = {
                  ...meta,
                  participants: Array.from(
                    new Set([...(meta.participants ?? []), ...additions.map((p) => p.id as string)])
                  ),
                  members: [
                    ...(meta.members ?? []),
                    ...additions.map((p) => ({
                      userId: p.id as string,
                      role: 'MEMBER' as const,
                      joinedAtGeneration: meta.generation ?? 1
                    }))
                  ]
                }
              }
            }
            // Tokens issued at invite must ride the next metadata write, or sends use a stale map.
            if (opts?.deliveryTokens && Object.keys(opts.deliveryTokens).length > 0) {
              nextMeta = {
                ...nextMeta,
                deliveryTokenMap: { ...nextMeta.deliveryTokenMap, ...opts.deliveryTokens }
              }
            }
            if (nextMeta !== meta) decryptedMetadata = nextMeta as typeof decryptedMetadata
          }

          return {
            ...c,
            participants: Array.from(uniqueMap.values()),
            decryptedMetadata,
            requiresKeyRotation: true
          }
        }
        return c
      })
    }))
  },

  removeParticipant: (conversationId, userId) => {
    import('@utils/crypto').then((m) =>
      m.forceRotateGroupSenderKey(conversationId).catch(captureAndLog)
    )
    set((state) => ({
      conversations: state.conversations.map((c) => {
        if (c.id === conversationId) {
          let decryptedMetadata = c.decryptedMetadata
          const meta = decryptedMetadata as
            | { v?: number; participants?: string[]; members?: GroupMemberEntry[] }
            | undefined
          if (meta?.v === 3) {
            decryptedMetadata = {
              ...meta,
              participants: meta.participants?.filter((pid) => pid !== userId),
              members: meta.members?.filter((m) => m.userId !== userId)
            } as typeof decryptedMetadata
          }
          return {
            ...c,
            participants: c.participants.filter((p) => p.id !== userId),
            decryptedMetadata,
            requiresKeyRotation: true
          }
        }
        return c
      })
    }))
  },

  updateParticipantRole: (conversationId, userId, role) => {
    set((state) => ({
      conversations: state.conversations.map((c) => {
        if (c.id === conversationId) {
          return {
            ...c,
            participants: c.participants.map((p) => (p.id === userId ? { ...p, role } : p))
          }
        }
        return c
      })
    }))
  },

  syncParticipantsFromMetadata: (conversationId, members) => {
    const roster = parseGroupMembers(members)
    const pseudoMap = getPseudonymMap(conversationId)
    set((state) => ({
      conversations: state.conversations.map((c) => {
        if (c.id !== conversationId) return c
        const existingById = new Map<string, Participant>()
        for (const participant of c.participants) {
          const legacyId = String(participant.id)
          existingById.set(String(getParticipantUserId(participant)), participant)
          existingById.set(legacyId, participant)
          const mappedId = pseudoMap?.[legacyId]
          if (mappedId) existingById.set(mappedId, participant)
        }
        const participants = roster.map((m) => {
          const existing = existingById.get(m.userId)
          return {
            ...existing,
            id: existing?.id ?? asUserId(m.userId),
            name: existing?.name || '',
            role: m.role as Participant['role']
          } as Participant
        })
        return { ...c, participants }
      })
    }))
  },

  updateConversationLastMessage: (conversationId, message) => {
    set((state) => applyLastMessagesToState(state, conversationId, [message]))
  },

  updateConversationLastMessages: (conversationId, messages) => {
    set((state) => applyLastMessagesToState(state, conversationId, messages))
  },

  forceConversationLastMessage: (conversationId, message) => {
    set((state) => {
      const conversation = state.conversations.find((c) => c.id === conversationId)
      if (!conversation) return state

      const meId = useAuthStore.getState().user?.id
      const updatedConversation = {
        ...conversation,
        lastMessage: message && isPreviewableMessage(message) ? withPreview(message) : null
      }
      const otherConversations = state.conversations.filter((c) => c.id !== conversationId)
      return {
        conversations: sortConversations([updatedConversation, ...otherConversations], meId)
      }
    })
  },

  performHandshake: async (conversationId: string) => {
    const { conversations } = get()
    const conv = conversations.find((c) => c.id === conversationId)
    if (!conv || conv.isGroup) return

    set((state) => ({
      conversations: state.conversations.map((c) =>
        c.id === conversationId ? { ...c, handshakeStatus: 'handshaking' } : c
      )
    }))

    try {
      const { establishSessionFromPreKeyBundle, fetchPreKeyBundle } = await import('@utils/crypto')
      const { shadowVault } = await import('@lib/shadowVaultDb')
      const { useAuthStore } = await import('./auth')

      const myId = useAuthStore.getState().user?.id
      const peer = conv.participants.find((p) => getParticipantUserId(p) !== myId)
      const peerId = peer ? getParticipantUserId(peer) : undefined
      if (!peerId) throw new Error('Peer not found')

      const bundle = await fetchPreKeyBundle(peerId)
      const { getSodiumLib } = await import('@utils/crypto')
      const sodium = await getSodiumLib()

      const { sessionKey, initiatorCiphertexts, identityChanged } =
        await establishSessionFromPreKeyBundle(bundle, peerId)

      if (identityChanged) {
        const { useMessageStore } = await import('@store/message')
        const { t } = await import('i18next')
        const peerName = peer?.name || peer?.user?.name || t('common:defaults.unknown_user')
        const warningText = t('common:security_key_changed', { name: peerName })
        useMessageStore.getState().addSystemMessage(conversationId, warningText)
      }

      return new Promise<void>((resolve, reject) => {
        const handler = (success: boolean, error?: string) => {
          clearTimeout(timeoutId)
          transportClient.off('handshake:completed', handler)
          if (success) {
            shadowVault
              .savePqDrSession({
                conversationId,
                peerDeviceId: bundle.deviceId,
                version: 1,
                negotiationStatus: 'ESTABLISHED',
                lastActivity: Date.now(),
                state: {
                  RK: sodium.to_base64(sessionKey, sodium.base64_variants.URLSAFE_NO_PADDING),
                  CKs: null,
                  CKr: null,
                  KEMs_pub: null,
                  KEMs_priv: null,
                  KEMr: null,
                  savedCt: null,
                  Ns: 0,
                  Nr: 0,
                  PN: 0
                }
              })
              .then(() => {
                set((state) => ({
                  conversations: state.conversations.map((c) =>
                    c.id === conversationId
                      ? { ...c, handshakeStatus: 'secure', encryptionMode: 'SPQR' }
                      : c
                  )
                }))
                resolve()
              })
              .catch(reject)
          } else {
            reject(new Error(error || 'Handshake failed'))
          }
        }

        const timeoutId = setTimeout(() => {
          transportClient.off('handshake:completed', handler)
          reject(new Error('Handshake timed out'))
        }, 5000)

        transportClient.on('handshake:completed', handler)
        transportClient.startHandshake(initiatorCiphertexts)
      })
    } catch (e: unknown) {
      logger.error('Handshake failed action:', e)
      set((state) => ({
        conversations: state.conversations.map((c) =>
          c.id === conversationId ? { ...c, handshakeStatus: 'failed' } : c
        )
      }))
      toast.error(
        i18n.t('errors:handshake_failed', { error: e instanceof Error ? e.message : String(e) })
      )
      throw e
    }
  },

  togglePinConversation: async (conversationId) => {
    const me = useAuthStore.getState().user
    const meId = me?.id
    if (!meId) return
    const existing = get().conversations.find((c) => c.id === conversationId)
    if (!existing) return

    const self = existing.participants.find((p) => p.id === meId)
    const nextPinned = !self?.isPinned
    const participants = self
      ? existing.participants.map((p) => (p.id === meId ? { ...p, isPinned: nextPinned } : p))
      : [
          ...existing.participants,
          {
            id: asUserId(meId),
            name: me.name || '',
            username: me.username || '',
            role: 'MEMBER' as const,
            isPinned: nextPinned
          } as Participant
        ]

    const updatedConversation = { ...existing, participants }
    set((state) => ({
      conversations: sortConversations(
        state.conversations.map((c) => (c.id === conversationId ? updatedConversation : c)),
        meId
      )
    }))
    // The pin is saved with the local conversation copy and survives reloads.
    try {
      const { shadowVault } = await import('@lib/shadowVaultDb')
      await shadowVault.saveConversation(updatedConversation)
    } catch (error) {
      logger.warn('Failed to save pinned conversation:', error)
    }
  }
}))
