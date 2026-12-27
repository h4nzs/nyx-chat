// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from 'vitest'
import type { Message } from '@nyx/shared'
import { asConversationId, asMessageId, asUserId } from '@nyx/shared'

vi.mock('@utils/crypto', () => ({
  encryptMessage: vi.fn(),
  encryptFile: vi.fn(),
  ensureGroupSession: vi.fn(),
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

vi.mock('@lib/api', () => ({ api: vi.fn(), authFetch: vi.fn(), ApiError: class extends Error {} }))
vi.mock('@lib/conversationAuth', () => ({ fetchConversationMetadata: vi.fn() }))
vi.mock('@lib/transportClient', () => ({
  transportClient: {
    connected: false,
    sendEvent: vi.fn(),
    timeout: vi.fn(() => ({ emit: vi.fn() }))
  },
  emitGroupKeyDistribution: vi.fn()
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
    upsertMessages: vi.fn().mockResolvedValue(undefined),
    getMessage: vi.fn().mockResolvedValue(null),
    deleteMessage: vi.fn().mockResolvedValue(undefined)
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
      conversations: [
        {
          id: 'c1',
          isGroup: false,
          participants: [
            { userId: 'u1', id: 'u1' },
            { userId: 'u2', id: 'u2' }
          ]
        }
      ],
      updateConversationLastMessage: vi.fn(),
      updateConversationLastMessages: vi.fn(),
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
  decryptMessageObject: vi.fn(async (raw: { id: string }) => {
    const index = Number(String(raw.id).replace('m-', ''))
    return decryptedMessage(index)
  }),
  evaluateControlMessage: vi.fn(async () => false),
  createRepliedToForStoryReply: vi.fn()
}))

import { useMessageStore } from '../../store/message'

function decryptedMessage(index: number): Message {
  return {
    id: asMessageId(`m-${index}`),
    type: 'USER',
    conversationId: asConversationId('c1'),
    senderId: asUserId('u2'),
    sender: { id: asUserId('u2') },
    content: `halo-${index}`,
    createdAt: new Date(1_700_000_000_000 + index).toISOString(),
    reactions: []
  } as Message
}

function rawMessage(index: number): Message {
  return {
    id: asMessageId(`m-${index}`),
    type: 'USER',
    conversationId: asConversationId('c1'),
    senderId: asUserId('u2'),
    content: 'A'.repeat(32),
    createdAt: new Date(1_700_000_000_000 + index).toISOString(),
    reactions: []
  } as Message
}

function summarize(samples: number[]): { p50Ms: number; p95Ms: number } {
  const sorted = samples.toSorted((a, b) => a - b)
  const at = (q: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))] ?? 0
  return {
    p50Ms: Math.round(at(0.5) * 1000) / 1000,
    p95Ms: Math.round(at(0.95) * 1000) / 1000
  }
}

const BENCH = process.env.NYX_BENCH === '1'
const BURST = 30
const RUNS = BENCH ? 10 : 2

describe('pipeline bench: message store update', () => {
  it('measures p50/p95 for addIncomingMessage and sequential/concurrent 30-message bursts', async () => {
    const samples: number[] = []
    let sequentialTotalMs = 0
    let sequentialSets = 0
    let concurrentTotalMs = 0
    let concurrentSets = 0
    let packetsTotalMs = 0
    let packetsSets = 0

    for (let run = 0; run < RUNS; run += 1) {
      useMessageStore.getState().reset()
      let sets = 0
      const unsubscribe = useMessageStore.subscribe(() => {
        sets += 1
      })
      const started = performance.now()
      for (let i = 0; i < BURST; i += 1) {
        const index = run * BURST + i
        const singleStarted = performance.now()
        const result = await useMessageStore
          .getState()
          .addIncomingMessage('c1', rawMessage(index) as never)
        samples.push(performance.now() - singleStarted)
        if (!result) throw new Error('addIncomingMessage returned null')
      }
      await new Promise((resolve) => setTimeout(resolve, 30))
      sequentialTotalMs += performance.now() - started
      sequentialSets += sets
      unsubscribe()

      useMessageStore.getState().reset()
      sets = 0
      const concurrentUnsubscribe = useMessageStore.subscribe(() => {
        sets += 1
      })
      const concurrentStarted = performance.now()
      const results = await Promise.all(
        Array.from({ length: BURST }, (_, i) =>
          useMessageStore.getState().addIncomingMessage('c1', rawMessage(run * BURST + i) as never)
        )
      )
      if (results.some((result) => !result)) {
        throw new Error('concurrent addIncomingMessage returned null')
      }
      await new Promise((resolve) => setTimeout(resolve, 30))
      concurrentTotalMs += performance.now() - concurrentStarted
      concurrentSets += sets
      concurrentUnsubscribe()

      useMessageStore.getState().reset()
      sets = 0
      const packetsUnsubscribe = useMessageStore.subscribe(() => {
        sets += 1
      })
      const packetsStarted = performance.now()
      for (let i = 0; i < BURST; i += 1) {
        const result = await useMessageStore
          .getState()
          .addIncomingMessage('c1', rawMessage(run * BURST + i) as never)
        if (!result) throw new Error('packet addIncomingMessage returned null')
        if (i < BURST - 1) await new Promise((resolve) => setTimeout(resolve, 3))
      }
      await new Promise((resolve) => setTimeout(resolve, 30))
      packetsTotalMs += performance.now() - packetsStarted
      packetsSets += sets
      packetsUnsubscribe()
    }

    const timing = summarize(samples)
    console.log(
      `pipeline bench (store update, ${samples.length} messages, burst ${BURST}):\n` +
        `  per message     : p50 ${timing.p50Ms} ms, p95 ${timing.p95Ms} ms\n` +
        `  sequential burst: mean total ${Math.round((sequentialTotalMs / RUNS) * 100) / 100} ms, mean sets ${Math.round((sequentialSets / RUNS) * 10) / 10}\n` +
        `  concurrent burst: mean total ${Math.round((concurrentTotalMs / RUNS) * 100) / 100} ms, mean sets ${Math.round((concurrentSets / RUNS) * 10) / 10}\n` +
        `  3ms packets     : mean total ${Math.round((packetsTotalMs / RUNS) * 100) / 100} ms, mean sets ${Math.round((packetsSets / RUNS) * 10) / 10}`
    )

    expect(useMessageStore.getState().messages.c1?.length).toBe(BURST)
    expect(timing.p50Ms).toBeGreaterThanOrEqual(0)
  })
})
