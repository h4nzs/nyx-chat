// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useMessageStore } from '../message'
import { ApiError } from '@lib/api'

const convId = 'conv1'
const sentBodies: Array<Record<string, unknown>> = []
let responses: Array<() => Promise<Record<string, unknown>>> = []

const conversationFetchMock = vi.fn((_id: string, _path: string, init: { body: string }) => {
  sentBodies.push(JSON.parse(init.body) as Record<string, unknown>)
  const next = responses.shift()
  if (!next) return new Promise(() => {})
  return next()
})

let nextProof: string | undefined
const pp = {
  take: vi.fn<() => Promise<string | undefined>>(),
  prefetch: vi.fn(),
  drop: vi.fn(),
  ensure: vi.fn()
}

vi.mock('@lib/privacyPass', () => ({
  takePrivacyPassSendProof: () => pp.take(),
  prefetchPrivacyPassSendProof: () => pp.prefetch(),
  dropPrivacyPassSendTokens: (...args: unknown[]) => pp.drop(...args),
  ensurePrivacyPassSendProof: (...args: unknown[]) => pp.ensure(...args)
}))

vi.mock('@utils/crypto', () => ({
  encryptMessage: vi.fn().mockResolvedValue({ ciphertext: 'ct', mk: undefined }),
  retrieveMessageKeySecurely: vi.fn().mockResolvedValue(null),
  deleteMessageKeySecurely: vi.fn().mockResolvedValue(undefined),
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
vi.mock('@lib/pqBoxSeal', () => ({ sealForDevice: vi.fn().mockResolvedValue(new Uint8Array(8)) }))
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
  ApiError: class ApiError extends Error {
    status: number
    constructor(status: number, message: string) {
      super(message)
      this.status = status
    }
  }
}))
vi.mock('@lib/conversationAuth', () => ({
  conversationFetch: (...args: unknown[]) =>
    conversationFetchMock(...(args as [string, string, { body: string }])),
  fetchConversationMetadata: vi.fn()
}))
vi.mock('@lib/shadowVaultDb', () => ({
  shadowVault: {
    upsertMessages: vi.fn().mockResolvedValue(undefined),
    getMessage: vi.fn().mockResolvedValue(null),
    getMessagesByConversation: vi.fn().mockResolvedValue([]),
    deleteMessage: vi.fn().mockResolvedValue(undefined),
    updateMessage: vi.fn().mockResolvedValue(undefined)
  },
  saveStoryKey: vi.fn()
}))

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
}

describe('send proof retry flow', () => {
  beforeEach(() => {
    vi.useRealTimers()
    sentBodies.length = 0
    responses = []
    conversationFetchMock.mockClear()
    nextProof = 'PROOF-1'
    pp.take.mockReset().mockImplementation(async () => {
      const value = nextProof
      nextProof = undefined
      return value
    })
    pp.prefetch.mockClear()
    pp.drop.mockReset().mockImplementation(async () => {
      nextProof = undefined
    })
    pp.ensure.mockReset().mockImplementation(async () => {
      nextProof = 'PROOF-2'
      return 'PROOF-2'
    })
    useMessageStore.setState({ messages: { [convId]: [] } } as never)
  })

  it('retries once with a fresh proof when the server says the proof is spent', async () => {
    responses = [
      () => Promise.reject(new ApiError(403, 'PP_PROOF_SPENT')),
      () => Promise.resolve({ id: 'msg-1', content: 'hello' })
    ]
    await useMessageStore.getState().sendMessage(convId, { content: 'hello' })
    await vi.waitFor(() => {
      expect(conversationFetchMock).toHaveBeenCalledTimes(2)
    })
    await flushMicrotasks()

    expect(sentBodies[0]?.ppProof).toBe('PROOF-1')
    expect(sentBodies[1]?.ppProof).toBe('PROOF-2')
    expect(pp.drop).toHaveBeenCalledTimes(1)
    expect(pp.ensure).toHaveBeenCalledTimes(1)
  })

  it('retries once on REQUIRED, then stops on a spent retry proof', async () => {
    responses = [
      () => Promise.reject(new ApiError(403, 'PP_PROOF_REQUIRED')),
      () => Promise.reject(new ApiError(403, 'PP_PROOF_SPENT'))
    ]
    await useMessageStore.getState().sendMessage(convId, { content: 'hello' })
    await vi.waitFor(() => {
      expect(conversationFetchMock).toHaveBeenCalledTimes(2)
    })
    await flushMicrotasks()

    expect(sentBodies[0]?.ppProof).toBe('PROOF-1')
    expect(sentBodies[1]?.ppProof).toBe('PROOF-2')
    expect(pp.drop).toHaveBeenCalledTimes(1)
    expect(pp.ensure).toHaveBeenCalledTimes(1)
  })

  it('concurrent quick sends use different proofs and both proceed', async () => {
    pp.take.mockResolvedValueOnce('PROOF-1').mockResolvedValueOnce('PROOF-2')
    responses = [
      () => new Promise((resolve) => setTimeout(() => resolve({ id: 'msg-1' }), 5)),
      () => new Promise((resolve) => setTimeout(() => resolve({ id: 'msg-2' }), 5))
    ]
    await Promise.all([
      useMessageStore.getState().sendMessage(convId, { content: 'one' }),
      useMessageStore.getState().sendMessage(convId, { content: 'two' })
    ])
    await vi.waitFor(() => {
      expect(conversationFetchMock).toHaveBeenCalledTimes(2)
    })
    await flushMicrotasks()

    expect(sentBodies.map((body) => body.ppProof)).toEqual(['PROOF-1', 'PROOF-2'])
  })
})
