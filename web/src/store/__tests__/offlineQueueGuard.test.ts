// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useMessageStore } from '../message'

const convId = 'conv1'

vi.mock('@utils/crypto', () => ({
  encryptMessage: vi.fn().mockResolvedValue({ ciphertext: 'ct', mk: undefined }),
  decryptMessage: vi.fn().mockResolvedValue({ content: 'plain' }),
  retrieveMessageKeySecurely: vi.fn().mockResolvedValue(undefined),
  storeMessageKeySecurely: vi.fn().mockResolvedValue(undefined),
  deleteMessageKeySecurely: vi.fn().mockResolvedValue(undefined),
  ensureGroupSession: vi.fn().mockResolvedValue(undefined),
  establishSessionFromPreKeyBundle: vi.fn().mockResolvedValue(undefined),
  deriveSessionKeyAsRecipient: vi.fn().mockResolvedValue(undefined),
  storeRatchetStateSecurely: vi.fn().mockResolvedValue(undefined),
  retrieveRatchetStateSecurely: vi.fn().mockResolvedValue(undefined),
  getPseudonymMap: vi.fn(() => undefined),
  getMyPseudonym: vi.fn().mockResolvedValue(undefined),
  ensureMyPseudonym: vi.fn().mockResolvedValue(undefined),
  resolveSenderIdentityForGroup: vi.fn().mockResolvedValue(undefined),
  PreKeyBundle: class {}
}))

vi.mock('@utils/feedback', () => ({ captureAndLog: vi.fn() }))

vi.mock('@lib/groupPseudonyms', () => ({
  isEphemeralReceipts: vi.fn(() => false),
  scheduleEphemeralReceipt: vi.fn(),
  RECEIPT_JITTER_MAX_MS: 1000,
  getDeliveryTokenMap: vi.fn(() => undefined)
}))

vi.mock('@lib/sodiumInitializer', () => ({
  getSodium: vi.fn().mockResolvedValue({
    from_base64: () => new Uint8Array(8),
    to_base64: () => 'x',
    base64_variants: { URLSAFE_NO_PADDING: 0, ORIGINAL: 1, URLSAFE: 2 }
  })
}))

vi.mock('@lib/crypto-worker-proxy', () => ({
  worker_crypto_box_seal: vi.fn().mockResolvedValue(new Uint8Array(8)),
  worker_crypto_secretbox_xchacha20poly1305_open_easy: vi.fn().mockResolvedValue(new Uint8Array(8))
}))

vi.mock('../profile', () => ({
  useProfileStore: {
    getState: () => ({ decryptAndCache: vi.fn().mockResolvedValue(null), profiles: {} })
  }
}))

vi.mock('../conversation', () => ({
  useConversationStore: {
    getState: () => ({
      conversations: [{ id: convId, participants: [{ userId: 'u1', id: 'u1' }], isGroup: false }],
      updateConversationLastMessage: vi.fn(),
      markKeyRotationNeeded: vi.fn()
    })
  }
}))

vi.mock('../auth', () => ({
  useAuthStore: {
    getState: () => ({ user: { id: 'u1', encryptedProfile: undefined }, hasRestoredKeys: true })
  }
}))

vi.mock('../dynamicIsland', () => ({
  default: { getState: () => ({}) },
  UploadActivity: class {}
}))

vi.mock('../connection', () => ({ useConnectionStore: { getState: () => ({}) } }))
vi.mock('../keychain', () => ({ useKeychainStore: { getState: () => ({}) } }))

vi.mock('@lib/keychainDb', () => ({
  getProfileKey: vi.fn().mockResolvedValue(undefined),
  storeMessageKeySecurely: vi.fn().mockResolvedValue(undefined),
  getGroupSenderState: vi.fn().mockResolvedValue(null),
  saveGroupSenderState: vi.fn().mockResolvedValue(undefined),
  getCachedGroupParticipants: vi.fn().mockResolvedValue(undefined)
}))

const sendCalls: Array<{
  conversationId: string
  message: Record<string, unknown>
  resolve: () => void
  reject: (err: unknown) => void
}> = []
vi.mock('@lib/mailboxDelivery', () => ({
  sendSealedMessage: (conversationId: string, message: Record<string, unknown>) =>
    new Promise<void>((resolve, reject) => {
      sendCalls.push({ conversationId, message, resolve, reject })
    })
}))
vi.mock('@lib/conversationAuth', () => ({
  fetchConversationMetadata: vi.fn()
}))
vi.mock('@lib/privacyPass', () => ({
  takePrivacyPassSendProof: vi.fn().mockResolvedValue(undefined),
  prefetchPrivacyPassSendProof: vi.fn(),
  ensurePrivacyPassSendProof: vi.fn().mockResolvedValue(undefined),
  dropPrivacyPassSendTokens: vi.fn().mockResolvedValue(undefined)
}))
vi.mock('@lib/transportClient', () => ({
  transportClient: {
    connected: true,
    sendEvent: vi.fn(),
    timeout: vi.fn(() => ({ emit: vi.fn() })),
    emitSessionKeyRequest: vi.fn(),
    emitGroupKeyDistribution: vi.fn().mockResolvedValue(undefined)
  },
  emitSessionKeyRequest: vi.fn(),
  emitGroupKeyDistribution: vi.fn().mockResolvedValue(undefined)
}))

type QueueItem = {
  tempId: number
  conversationId: string
  data: Record<string, unknown>
  timestamp: number
  attempt: number
  nextRetryAt?: number
}
let queue: QueueItem[] = []
const getQueueItems = vi.fn(async () => [...queue])
const removeFromQueue = vi.fn(async (tempId: number) => {
  queue = queue.filter((q) => q.tempId !== tempId)
})
const updateQueueAttempt = vi.fn(async (_tempId: number, _attempt: number) => {})
vi.mock('@lib/offlineQueueDb', () => ({
  addToQueue: vi.fn(),
  getQueueItems: () => getQueueItems(),
  removeFromQueue: (tempId: number) => removeFromQueue(tempId),
  updateQueueAttempt: (tempId: number, attempt: number) => updateQueueAttempt(tempId, attempt)
}))

vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }))
vi.mock('../../i18n', () => ({ default: { t: (k: string, d: string) => d } }))
vi.mock('@lib/messagePipeline', () => ({
  decryptMessageObject: vi.fn(),
  evaluateControlMessage: vi.fn(),
  createRepliedToForStoryReply: vi.fn()
}))
vi.mock('@lib/api', () => ({
  api: vi.fn(),
  authFetch: vi.fn(),
  ApiError: class ApiError extends Error {}
}))
vi.mock('@lib/shadowVaultDb', () => ({
  shadowVault: {
    upsertMessages: vi.fn().mockResolvedValue(undefined),
    getMessage: vi.fn().mockResolvedValue(null),
    deleteMessage: vi.fn().mockResolvedValue(undefined)
  },
  saveStoryKey: vi.fn()
}))

const mkItem = (tempId: number): QueueItem => ({
  tempId,
  conversationId: convId,
  data: { content: `halo-${tempId}` },
  timestamp: Date.now() + tempId,
  attempt: 0
})

const mkOptimistic = (tempId: number) => ({
  id: `temp_${tempId}`,
  tempId,
  conversationId: convId,
  senderId: 'u1',
  content: `halo-${tempId}`,
  createdAt: '2026-01-01T00:00:00.000Z',
  status: 'SENDING',
  optimistic: true,
  reactions: []
})

async function waitForSends(count: number): Promise<void> {
  for (let i = 0; i < 20 && sendCalls.length < count; i += 1) {
    await vi.advanceTimersByTimeAsync(10)
  }
}

describe('processOfflineQueue re-entrancy guard (ROBUSTNESS)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    queue = []
    sendCalls.length = 0
    getQueueItems.mockClear()
    removeFromQueue.mockClear()
    updateQueueAttempt.mockClear()
    useMessageStore.setState({
      messages: { [convId]: [mkOptimistic(1), mkOptimistic(2)] }
    } as never)
  })

  afterEach(() => {
    useMessageStore.setState({ messages: {} } as never)
    vi.useRealTimers()
  })

  it('a second caller while drain is running does not resend the same item; a rerun drains new items', async () => {
    queue = [mkItem(1)]

    const p1 = useMessageStore.getState().processOfflineQueue()
    await waitForSends(1)
    expect(sendCalls.length).toBe(1)
    expect(sendCalls[0]!.message.content).toBe('halo-1')

    await useMessageStore.getState().processOfflineQueue()
    expect(sendCalls.length).toBe(1)

    queue.push(mkItem(2))

    sendCalls[0]!.resolve()
    await vi.advanceTimersByTimeAsync(150)
    await p1

    expect(removeFromQueue).toHaveBeenCalledWith(1)
    expect(sendCalls.length).toBe(2)

    sendCalls[1]!.resolve()
    await vi.advanceTimersByTimeAsync(150)
    expect(removeFromQueue).toHaveBeenCalledWith(2)

    const sentContents = sendCalls.map((call) => call.message.content)
    expect(sentContents).toEqual(['halo-1', 'halo-2'])
    expect(queue).toHaveLength(0)
  })

  it('a second caller without new items is still safe (rerun no-op, no resend)', async () => {
    queue = [mkItem(1)]

    const p1 = useMessageStore.getState().processOfflineQueue()
    await waitForSends(1)
    await useMessageStore.getState().processOfflineQueue()

    sendCalls[0]!.resolve()
    await vi.advanceTimersByTimeAsync(300)
    await p1

    expect(sendCalls.length).toBe(1)
    expect(removeFromQueue).toHaveBeenCalledTimes(1)
    expect(removeFromQueue).toHaveBeenCalledWith(1)
  })

  it('skips a fresh retry until its deadline, then sends once', async () => {
    queue = [
      {
        ...mkItem(1),
        attempt: 1,
        nextRetryAt: Date.now() + 5_000
      }
    ]

    await useMessageStore.getState().processOfflineQueue()
    expect(sendCalls.length).toBe(0)
    expect(removeFromQueue).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(4_999)
    expect(sendCalls.length).toBe(0)

    await vi.advanceTimersByTimeAsync(1)
    await waitForSends(1)
    expect(sendCalls.length).toBe(1)
    expect(sendCalls[0]!.message.content).toBe('halo-1')

    sendCalls[0]!.resolve()
    await vi.advanceTimersByTimeAsync(150)
    expect(removeFromQueue).toHaveBeenCalledWith(1)
  })

  it('expires and drops a row older than 24h without sending it', async () => {
    queue = [
      {
        ...mkItem(1),
        timestamp: Date.now() - 24 * 60 * 60 * 1000 - 1
      }
    ]

    await useMessageStore.getState().processOfflineQueue()

    expect(sendCalls.length).toBe(0)
    expect(removeFromQueue).toHaveBeenCalledWith(1)
    expect(useMessageStore.getState().messages[convId]?.[0]).toMatchObject({
      id: 'temp_1',
      error: true,
      status: 'FAILED'
    })
  })
})
