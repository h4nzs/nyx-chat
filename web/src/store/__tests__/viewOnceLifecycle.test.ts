// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import type { Message } from '@nyx/shared'
import { asConversationId, asMessageId, asUserId } from '@nyx/shared'

const mocks = vi.hoisted(() => ({
  upsertMessages: vi.fn(async (_messages: Message[]) => {}),
  deleteMessage: vi.fn(async (_id: string) => {}),
  getMessage: vi.fn(async (_id: string) => null as Message | null),
  authFetch: vi.fn(async (..._args: unknown[]) => ({})),
  deleteCachedBlobUrl: vi.fn(),
  removeEncryptedFromOPFS: vi.fn(async (_key: string) => {}),
  deleteMessageKeySecurely: vi.fn(async (_id: string) => {}),
  decryptMessageObject: vi.fn(),
  sendSealedViewOnceOpened: vi.fn(async (..._args: unknown[]) => {}),
  updateConversationLastMessage: vi.fn(),
  updateConversationLastMessages: vi.fn(),
  conversationList: [] as Array<Record<string, unknown>>,
  vaultMessages: new Map<string, Message>()
}))

vi.mock('@utils/crypto', () => ({
  encryptMessage: vi.fn(),
  encryptFile: vi.fn(),
  ensureGroupSession: vi.fn(),
  getPseudonymMap: vi.fn(() => undefined),
  resolvePseudonymToUserId: vi.fn((_conversationId: string, rawId: string) => rawId),
  decryptMessage: vi.fn(),
  retrieveMessageKeySecurely: vi.fn(),
  storeMessageKeySecurely: vi.fn(),
  deleteMessageKeySecurely: (id: string) => mocks.deleteMessageKeySecurely(id),
  deriveSessionKeyAsRecipient: vi.fn(),
  storeRatchetStateSecurely: vi.fn(),
  retrieveRatchetStateSecurely: vi.fn()
}))

vi.mock('@lib/api', () => ({
  api: vi.fn(),
  authFetch: (...args: unknown[]) => mocks.authFetch(...args),
  ApiError: class extends Error {}
}))
vi.mock('@utils/blobCache', () => ({
  deleteCachedBlobUrl: (key: string) => mocks.deleteCachedBlobUrl(key)
}))
vi.mock('@lib/opfsStorage', () => ({
  removeEncryptedFromOPFS: (key: string) => mocks.removeEncryptedFromOPFS(key)
}))
vi.mock('@lib/mailboxDelivery', () => ({
  sendSealedViewOnceOpened: (...args: unknown[]) => mocks.sendSealedViewOnceOpened(...args)
}))
vi.mock('@lib/conversationAuth', () => ({ fetchConversationMetadata: vi.fn() }))
vi.mock('@lib/transportClient', () => ({
  transportClient: {
    connected: false,
    sendEvent: vi.fn(),
    timeout: vi.fn(() => ({ emit: vi.fn() }))
  },
  emitGroupKeyDistribution: vi.fn(),
  emitGroupKeyRequest: vi.fn()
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
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }))
vi.mock('@lib/offlineQueueDb', () => ({
  addToQueue: vi.fn(),
  getQueueItems: vi.fn(async () => []),
  removeFromQueue: vi.fn(),
  updateQueueAttempt: vi.fn()
}))

vi.mock('@lib/shadowVaultDb', () => ({
  shadowVault: {
    upsertMessages: (messages: Message[]) => mocks.upsertMessages(messages),
    getMessage: (id: string) => mocks.getMessage(id),
    deleteMessage: (id: string) => mocks.deleteMessage(id),
    savePendingVaultBatch: vi.fn(),
    listPendingVaultBatches: vi.fn(async () => []),
    deletePendingVaultBatch: vi.fn()
  },
  saveStoryKey: vi.fn()
}))
vi.mock('@store/profile', () => ({
  useProfileStore: {
    getState: () => ({ decryptAndCache: vi.fn(), profiles: {} })
  }
}))
vi.mock('@store/auth', () => ({
  useAuthStore: {
    getState: () => ({ user: { id: 'u1' }, blockedUserIds: [], accessToken: 't' })
  }
}))
vi.mock('@store/conversation', () => ({
  useConversationStore: {
    getState: () => ({
      conversations: mocks.conversationList,
      updateConversationLastMessage: (...args: unknown[]) =>
        mocks.updateConversationLastMessage(...args),
      updateConversationLastMessages: (...args: unknown[]) =>
        mocks.updateConversationLastMessages(...args),
      markKeyRotationNeeded: vi.fn()
    })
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
vi.mock('@utils/messageOrder', () => ({ compareMessagesByOrder: vi.fn(() => 0) }))
vi.mock('@lib/messagePipeline', () => ({
  decryptMessageObject: (...args: unknown[]) => mocks.decryptMessageObject(...args),
  evaluateControlMessage: vi.fn(async () => false),
  createRepliedToForStoryReply: vi.fn()
}))

const { useMessageStore } = await import('../message')

function message(overrides: Partial<Message> & Record<string, unknown> = {}): Message {
  return {
    id: asMessageId('m-1'),
    type: 'USER',
    conversationId: asConversationId('c1'),
    senderId: asUserId('u1'),
    sender: { id: asUserId('u1') },
    content: null,
    createdAt: new Date().toISOString(),
    sentAt: Date.now(),
    reactions: [],
    ...overrides
  } as Message
}

const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.vaultMessages.clear()
  mocks.getMessage.mockImplementation(async (id: string) => mocks.vaultMessages.get(id) ?? null)
  mocks.conversationList.splice(0, mocks.conversationList.length, {
    id: 'c1',
    isGroup: false,
    participants: [
      { id: 'u1', userId: 'u1' },
      { id: 'u2', userId: 'u2' }
    ],
    lastMessage: undefined
  })
  useMessageStore.getState().reset()
})

afterEach(() => {
  useMessageStore.getState().reset()
})

describe('view-once store lifecycle', () => {
  it('erases the sender payload after a successful send but keeps R2 cleanup fields', async () => {
    const optimistic = message({
      id: asMessageId('temp_1'),
      tempId: 1,
      optimistic: true,
      status: 'SENDING',
      isViewOnce: true,
      content: JSON.stringify({ type: 'file', url: 'https://r2.example/old.enc', key: 'old-key' }),
      fileUrl: 'https://r2.example/old.enc',
      fileKey: 'old-key',
      fileName: 'secret.png',
      fileType: 'image/png',
      fileSize: 123
    })
    useMessageStore.setState({ messages: { c1: [optimistic] } })

    await useMessageStore.getState().replaceOptimisticMessage('c1', 1, {
      ...message({
        id: asMessageId('m-sent'),
        tempId: 1,
        isViewOnce: true,
        status: 'SENT',
        optimistic: false,
        content: JSON.stringify({
          type: 'file',
          url: 'https://r2.example/final.enc',
          key: 'old-key',
          keyToken: 'tok-1'
        }),
        fileUrl: 'https://r2.example/final.enc',
        fileKey: 'old-key',
        fileKeyToken: 'tok-1',
        fileName: 'secret.png',
        fileType: 'image/png',
        fileSize: 123
      })
    })
    await flushAsync()

    const sent = useMessageStore.getState().messages.c1?.find((m) => m.id === 'm-sent')
    expect(sent).toMatchObject({
      isViewOnce: true,
      content: null,
      fileUrl: 'https://r2.example/final.enc',
      fileKeyToken: 'tok-1',
      fileKey: undefined,
      fileName: undefined,
      fileType: undefined,
      fileSize: undefined,
      optimistic: false
    })
    expect(mocks.deleteCachedBlobUrl).toHaveBeenCalledWith('old-key')
    expect(mocks.removeEncryptedFromOPFS).toHaveBeenCalledWith('old-key')
    expect(mocks.deleteMessageKeySecurely).toHaveBeenCalledWith('m-sent')
    expect(mocks.sendSealedViewOnceOpened).not.toHaveBeenCalled()
  })

  it('opens an incoming view-once and notifies the sender', async () => {
    const incoming = message({
      id: asMessageId('m-in'),
      senderId: asUserId('u2'),
      sender: { id: asUserId('u2') },
      isViewOnce: true,
      content: JSON.stringify({ type: 'file', url: 'https://r2.example/in.enc', key: 'k-in' }),
      fileUrl: 'https://r2.example/in.enc',
      fileKey: 'k-in',
      fileKeyToken: 'tok-in',
      fileName: 'in.png',
      fileType: 'image/png',
      fileSize: 50
    })
    useMessageStore.setState({ messages: { c1: [incoming] } })

    useMessageStore.getState().openViewOnceMessage('c1', 'm-in')
    await flushAsync()

    const opened = useMessageStore.getState().messages.c1?.find((m) => m.id === 'm-in')
    expect(opened).toMatchObject({
      isViewed: true,
      viewOnceState: 'opened',
      isDeletedLocal: false,
      content: null,
      fileUrl: undefined,
      fileKey: undefined,
      fileKeyToken: undefined
    })
    expect(mocks.sendSealedViewOnceOpened).toHaveBeenCalledWith('c1', 'm-in', 'u2')
    expect(mocks.deleteMessageKeySecurely).toHaveBeenCalledWith('m-in')
  })

  it('keeps a view-once message retryable when decryption is not ready yet', async () => {
    vi.useFakeTimers()
    try {
      const waiting = message({
        id: asMessageId('m-wait'),
        senderId: asUserId('u2'),
        sender: { id: asUserId('u2') },
        isViewOnce: true,
        content: 'waiting_for_key'
      })
      mocks.decryptMessageObject.mockResolvedValue(waiting)

      const pending = useMessageStore.getState().addIncomingMessage(
        'c1',
        message({
          id: asMessageId('m-wait'),
          senderId: asUserId('u2'),
          sender: { id: asUserId('u2') },
          isViewOnce: true,
          content: 'ciphertext'
        })
      )
      await vi.advanceTimersByTimeAsync(600)
      await pending
      await vi.advanceTimersByTimeAsync(50)

      const stored = useMessageStore.getState().messages.c1?.find((m) => m.id === 'm-wait')
      expect(stored).toBeDefined()
      expect(stored?.viewOnceState).toBeUndefined()
      expect(stored?.content).toBe('waiting_for_key')
    } finally {
      vi.useRealTimers()
    }
  })

  it('marks a vault-only sender message opened and deletes its R2 upload', async () => {
    const vaultTarget = message({
      id: asMessageId('m-vault'),
      isViewOnce: true,
      content: JSON.stringify({
        type: 'file',
        url: 'https://r2.example/vault.enc',
        keyToken: 'tok-v'
      }),
      fileUrl: 'https://r2.example/vault.enc',
      fileKeyToken: 'tok-v',
      fileName: 'vault.png',
      fileType: 'image/png'
    })
    mocks.vaultMessages.set('m-vault', vaultTarget)
    mocks.conversationList[0]!.lastMessage = vaultTarget

    const ok = await useMessageStore.getState().markViewOnceOpenedByPeer('c1', 'm-vault')
    await flushAsync()

    expect(ok).toBe(true)
    expect(mocks.upsertMessages).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'm-vault',
        isViewed: true,
        viewOnceState: 'opened',
        isDeletedLocal: false,
        content: null,
        fileUrl: undefined,
        fileKeyToken: undefined
      })
    ])
    expect(mocks.authFetch).toHaveBeenCalledWith('/api/uploads/delete', {
      method: 'POST',
      body: JSON.stringify({ key: 'vault.enc', keyToken: 'tok-v' })
    })
    expect(mocks.updateConversationLastMessage).toHaveBeenCalledWith(
      'c1',
      expect.objectContaining({ id: 'm-vault', viewOnceState: 'opened' })
    )
  })
})
