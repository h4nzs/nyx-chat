// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import type { Message } from '@nyx/shared'
import { asConversationId, asMessageId, asUserId } from '@nyx/shared'

const state = vi.hoisted(() => ({
  decryptedByContent: {} as Record<string, Message>
}))

vi.mock('@utils/crypto', () => ({
  encryptMessage: vi.fn(),
  encryptFile: vi.fn(),
  encryptGroupMetadata: vi.fn().mockResolvedValue('meta'),
  decryptGroupMetadata: vi.fn().mockResolvedValue(null),
  forceRotateGroupSenderKey: vi.fn().mockResolvedValue(undefined),
  ensureGroupSession: vi.fn(),
  checkAndRefillOneTimePreKeys: vi.fn(),
  getPseudonymMap: vi.fn(() => undefined),
  resolvePseudonymToUserId: vi.fn((_conversationId: string, rawId: string) => rawId),
  decryptMessage: vi.fn(),
  retrieveMessageKeySecurely: vi.fn(),
  storeMessageKeySecurely: vi.fn(),
  deleteMessageKeySecurely: vi.fn(),
  deriveSessionKeyAsRecipient: vi.fn(),
  storeRatchetStateSecurely: vi.fn(),
  retrieveRatchetStateSecurely: vi.fn()
}))

vi.mock('@lib/api', () => ({
  api: vi.fn().mockResolvedValue([]),
  authFetch: vi.fn(),
  ApiError: class extends Error {}
}))
vi.mock('@lib/conversationAuth', () => ({ fetchConversationMetadata: vi.fn() }))
vi.mock('@lib/transportClient', () => ({
  transportClient: { connected: false, sendEvent: vi.fn(), on: vi.fn() },
  emitSessionKeyRequest: vi.fn(),
  emitGroupKeyDistribution: vi.fn(),
  emitMetadataUpdated: vi.fn(),
  fireGhostSync: vi.fn(),
  disconnectSocket: vi.fn(),
  connectSocket: vi.fn()
}))
vi.mock('../verification', () => ({
  useVerificationStore: { getState: () => ({ loadInitialStatus: vi.fn() }) }
}))
vi.mock('@lib/sendTiming', () => ({ applyMaximumSendDelay: vi.fn() }))
vi.mock('@lib/deliveryReceipts', () => ({ sendDeliveryReceipts: vi.fn() }))
vi.mock('@utils/feedback', () => ({ captureAndLog: vi.fn() }))
vi.mock('@lib/apiErrorText', () => ({
  apiErrorTranslator: (key: string) => key,
  formatApiErrorCode: () => '',
  formatApiErrorOr: (_e: unknown, fallback: string) => fallback
}))
vi.mock('@lib/fileUtils', () => ({ sanitizeDisplayFilename: (name: string) => name }))
vi.mock('@lib/sandboxLimitNotice', () => ({ reportSandboxLimit: vi.fn() }))
vi.mock('react-hot-toast', () => ({
  default: { error: vi.fn(), success: vi.fn(), loading: vi.fn() }
}))
vi.mock('@lib/offlineQueueDb', () => ({
  addToQueue: vi.fn(),
  getQueueItems: vi.fn(async () => []),
  removeFromQueue: vi.fn(),
  updateQueueAttempt: vi.fn()
}))
vi.mock('@lib/shadowVaultDb', () => ({
  shadowVault: {
    upsertMessages: vi.fn().mockResolvedValue(undefined),
    getMessage: vi.fn().mockResolvedValue(null),
    deleteMessage: vi.fn().mockResolvedValue(undefined)
  },
  saveStoryKey: vi.fn()
}))
vi.mock('@store/profile', () => ({
  useProfileStore: { getState: () => ({ decryptAndCache: vi.fn(), profiles: {} }) }
}))
vi.mock('../auth', () => ({
  useAuthStore: {
    getState: () => ({ user: { id: 'me' }, loginGeneration: 0, blockedUserIds: [] }),
    setState: vi.fn(),
    subscribe: vi.fn()
  }
}))
vi.mock('@store/dynamicIsland', () => ({
  default: { getState: () => ({ addActivity: vi.fn() }) },
  UploadActivity: class {}
}))
vi.mock('@store/connection', () => ({ useConnectionStore: { getState: () => ({}) } }))
vi.mock('@store/keychain', () => ({
  useKeychainStore: { getState: () => ({ keysUpdated: vi.fn() }) }
}))
vi.mock('@lib/keychainDb', () => ({
  getProfileKey: vi.fn(),
  getGroupSenderState: vi.fn().mockResolvedValue(null),
  saveGroupSenderState: vi.fn(),
  getCachedGroupParticipants: vi.fn(),
  saveProfileKey: vi.fn()
}))
vi.mock('@lib/contactStore', () => ({
  noteDirectMessageContact: vi.fn().mockResolvedValue(undefined),
  seedContactsFromConversation: vi.fn()
}))
vi.mock('@lib/messageParsing', () => ({
  parseReaction: vi.fn(() => null),
  parseEdit: vi.fn(() => null),
  parseSilent: vi.fn(() => null),
  processMessagesAndReactions: vi.fn()
}))
vi.mock('@lib/coverTraffic', () => ({ coverTargetAllowed: vi.fn(() => false) }))
vi.mock('@lib/groupPseudonyms', () => ({
  isEphemeralReceipts: vi.fn(() => false),
  scheduleEphemeralReceipt: vi.fn(),
  RECEIPT_JITTER_MAX_MS: 1000
}))
vi.mock('../../i18n', () => ({ default: { t: (_key: string, fallback: string) => fallback } }))
vi.mock('@utils/tempId', () => ({ generateTempId: vi.fn(() => 1) }))
vi.mock('@utils/messageOrder', () => ({
  compareMessagesByOrder: (a: { createdAt: string }, b: { createdAt: string }) =>
    a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0
}))
vi.mock('@lib/messagePipeline', () => ({
  decryptMessageObject: vi.fn(
    async (raw: { content?: string }) => state.decryptedByContent[raw.content ?? '']
  ),
  evaluateControlMessage: vi.fn(async () => false),
  createRepliedToForStoryReply: vi.fn()
}))

import { useMessageStore } from '../message'
import { useConversationStore } from '../conversation'

function rawMessage(index: number, content: string): Message {
  return {
    id: asMessageId(`raw-${index}`),
    type: 'USER',
    conversationId: asConversationId('conv1'),
    senderId: asUserId('peer'),
    content,
    createdAt: new Date(1_700_000_000_000 + index).toISOString(),
    reactions: []
  } as Message
}

function decryptedMessage(index: number): Message {
  return {
    id: asMessageId(`m-${index}`),
    type: 'USER',
    conversationId: asConversationId('conv1'),
    senderId: asUserId('peer'),
    sender: { id: asUserId('peer') },
    content: `halo-${index}`,
    createdAt: new Date(1_700_000_000_000 + index).toISOString(),
    reactions: []
  } as Message
}

describe('incoming batch unread counting', () => {
  beforeEach(() => {
    useMessageStore.getState().reset()
    useConversationStore.setState({
      conversations: [
        {
          id: asConversationId('conv1'),
          isGroup: false,
          participants: [
            { id: asUserId('me'), role: 'MEMBER' },
            { id: asUserId('peer'), role: 'MEMBER' }
          ],
          lastMessage: null,
          unreadCount: 0
        }
      ],
      activeId: null
    } as never)
    state.decryptedByContent = {}
  })

  afterEach(() => {
    useMessageStore.getState().reset()
  })

  it('counts two unread messages delivered in one batch', async () => {
    state.decryptedByContent = {
      first: decryptedMessage(0),
      second: decryptedMessage(1)
    }
    await useMessageStore.getState().addIncomingMessage('conv1', rawMessage(0, 'first') as never)
    await useMessageStore.getState().addIncomingMessage('conv1', rawMessage(1, 'second') as never)
    expect(useMessageStore.getState().messages.conv1 ?? []).toHaveLength(0)

    await new Promise((resolve) => setTimeout(resolve, 40))

    const conversation = useConversationStore.getState().conversations.find((c) => c.id === 'conv1')
    expect(useMessageStore.getState().messages.conv1?.map((m) => m.id)).toEqual(['m-0', 'm-1'])
    expect(conversation?.unreadCount).toBe(2)
    expect(conversation?.lastMessage?.id).toBe('m-1')
  })
})
