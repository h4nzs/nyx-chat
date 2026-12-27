// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { stableMessageId, useMessageStore } from '../message'

const convId = 'conv1'
let conversationParticipants: Array<Record<string, unknown>> = [{ userId: 'u1', id: 'u1' }]
let restPayload: Record<string, unknown> | null = null
const sendSealedMessageMock = vi.fn(
  async (_conversationId: string, _payload: Record<string, unknown>) => ({
    id: 'm',
    createdAt: new Date().toISOString(),
    delivered: 1
  })
)
const conversationFetchMock = vi.fn((_id: string, _path: string, init: { body: string }) => {
  restPayload = JSON.parse(init.body) as Record<string, unknown>
  return new Promise(() => {})
})

vi.mock('@utils/crypto', () => ({
  encryptMessage: vi.fn().mockResolvedValue({ ciphertext: 'ct', mk: undefined }),
  storeMessageKeySecurely: vi.fn().mockResolvedValue(undefined),
  ensureGroupSession: vi.fn().mockResolvedValue(undefined),
  establishSessionFromPreKeyBundle: vi.fn().mockResolvedValue(undefined),
  deriveSessionKeyAsRecipient: vi.fn().mockResolvedValue(undefined),
  storeRatchetStateSecurely: vi.fn().mockResolvedValue(undefined),
  retrieveRatchetStateSecurely: vi.fn().mockResolvedValue(undefined),
  PreKeyBundle: class {}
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

vi.mock('@lib/pqBoxSeal', () => ({
  sealForDevice: vi.fn().mockResolvedValue(new Uint8Array(8))
}))

vi.mock('../profile', () => ({
  useProfileStore: {
    getState: () => ({ decryptAndCache: vi.fn().mockResolvedValue(null), profiles: {} })
  }
}))

vi.mock('../conversation', () => ({
  useConversationStore: {
    getState: () => ({
      conversations: [{ id: convId, participants: conversationParticipants, isGroup: false }],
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

vi.mock('../connection', () => ({
  useConnectionStore: { getState: () => ({}) }
}))

vi.mock('../keychain', () => ({
  useKeychainStore: { getState: () => ({}) }
}))

vi.mock('@lib/keychainDb', () => ({
  getProfileKey: vi.fn().mockResolvedValue(undefined),
  storeMessageKeySecurely: vi.fn().mockResolvedValue(undefined),
  getGroupSenderState: vi.fn().mockResolvedValue(null),
  saveGroupSenderState: vi.fn().mockResolvedValue(undefined)
}))

vi.mock('@lib/transportClient', () => ({
  transportClient: {
    connected: true,
    timeout: vi.fn(() => ({ emit: vi.fn() })),
    emitSessionKeyRequest: vi.fn(),
    emitGroupKeyDistribution: vi.fn().mockResolvedValue(undefined),
    sendEvent: vi.fn()
  }
}))

vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }))
vi.mock('../../i18n', () => ({ default: { t: (k: string, d: string) => d } }))
vi.mock('@lib/messagePipeline', () => ({
  decryptMessageObject: vi.fn(),
  evaluateControlMessage: vi.fn(),
  createRepliedToForStoryReply: vi.fn()
}))
vi.mock('@lib/offlineQueueDb', () => ({
  addToQueue: vi.fn(),
  getQueueItems: vi.fn().mockResolvedValue([]),
  removeFromQueue: vi.fn(),
  updateQueueAttempt: vi.fn().mockResolvedValue(undefined)
}))
vi.mock('@lib/api', () => ({
  api: vi.fn(),
  authFetch: vi.fn(),
  ApiError: class ApiError extends Error {}
}))
vi.mock('@lib/mailboxDelivery', () => ({
  sendSealedMessage: (conversationId: string, payload: Record<string, unknown>) =>
    sendSealedMessageMock(conversationId, payload)
}))
vi.mock('@lib/conversationAuth', () => ({
  conversationFetch: (...args: unknown[]) =>
    conversationFetchMock(...(args as [string, string, { body: string }])),
  fetchConversationMetadata: vi.fn()
}))
vi.mock('@lib/privacyPass', () => ({
  takePrivacyPassSendProof: vi.fn().mockResolvedValue(undefined),
  prefetchPrivacyPassSendProof: vi.fn(),
  ensurePrivacyPassSendProof: vi.fn().mockResolvedValue(undefined),
  dropPrivacyPassSendTokens: vi.fn().mockResolvedValue(undefined)
}))
vi.mock('@lib/shadowVaultDb', () => ({
  shadowVault: { upsertMessages: vi.fn().mockResolvedValue(undefined) },
  saveStoryKey: vi.fn()
}))

describe('Optimistic send terminal-state guarantee (H1)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    conversationParticipants = [{ userId: 'u1', id: 'u1' }]
    restPayload = null
    conversationFetchMock.mockClear()
    sendSealedMessageMock.mockReset()
    sendSealedMessageMock.mockResolvedValue({
      id: 'm',
      createdAt: new Date().toISOString(),
      delivered: 1
    })
    useMessageStore.setState({ messages: { [convId]: [] } } as any)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('optimistic bubble turns FAILED when the emit callback never fires', async () => {
    sendSealedMessageMock.mockImplementation(() => new Promise(() => {}))
    await useMessageStore.getState().sendMessage(convId, { content: 'hello' })

    const msgs = useMessageStore.getState().messages[convId] || []
    const opt = msgs.find((m) => m.optimistic)
    expect(opt).toBeTruthy()
    expect(opt!.status).toBe('SENDING')

    await vi.advanceTimersByTimeAsync(21000)

    const after = (useMessageStore.getState().messages[convId] || []).find((m) => m.id === opt!.id)
    expect(after).toBeTruthy()
    expect(after!.status).toBe('FAILED')
    expect((after as any).error).toBe(true)
  })

  it('sends through the sealed mailbox, not /api/messages', async () => {
    sendSealedMessageMock.mockImplementation(() => new Promise(() => {}))
    conversationParticipants = [
      { id: 'u2', userId: 'u2', devices: [{ id: 'd2', pqPublicKey: 'pq-b64' }] }
    ]
    await useMessageStore.getState().sendMessage(convId, { content: 'hello' })
    await vi.advanceTimersByTimeAsync(0)

    expect(sendSealedMessageMock).toHaveBeenCalledTimes(1)
    expect(conversationFetchMock).not.toHaveBeenCalled()
    expect(restPayload).toBeNull()
    const sentPayload = sendSealedMessageMock.mock.calls[0]![1] as {
      id: string
      idempotencyKey: string
    }
    const match = /^conv1:(\d+)$/.exec(sentPayload.idempotencyKey)
    expect(match).toBeTruthy()
    expect(sentPayload.id).toBe(stableMessageId(convId, Number(match![1])))
  })

  it('stableMessageId is deterministic per conversation+tempId and unique across them', () => {
    expect(stableMessageId('conv-1', 42)).toBe(stableMessageId('conv-1', 42))
    expect(stableMessageId('conv-1', 42)).not.toBe(stableMessageId('conv-1', 43))
    expect(stableMessageId('conv-1', 42)).not.toBe(stableMessageId('conv-2', 42))
    expect(stableMessageId('conv-1', 42)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    )
  })
})
