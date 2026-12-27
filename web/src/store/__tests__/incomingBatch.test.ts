// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import type { Message } from '@nyx/shared'
import { asConversationId, asMessageId, asUserId } from '@nyx/shared'

const state = vi.hoisted(() => ({
  decrypted: null as Message | null,
  decryptedByContent: {} as Record<string, Message>,
  reactionFor: null as { targetMessageId: string; emoji: string } | null,
  decryptEvents: [] as string[],
  decryptDelays: {} as Record<string, number>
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

const upsertMessages = vi.hoisted(() => vi.fn(async (_messages: Message[]) => {}))
const pendingVaultStore = vi.hoisted(() => {
  const rows = new Map<string, { id: string; conversationId: string; messages: Message[] }>()
  let nextId = 1
  return {
    rows,
    save: vi.fn(async (conversationId: string, messages: Message[]) => {
      const id = `pending-${nextId}`
      nextId += 1
      rows.set(id, { id, conversationId, messages })
      return id
    }),
    list: vi.fn(async () => [...rows.values()]),
    remove: vi.fn(async (id: string) => {
      rows.delete(id)
    })
  }
})
vi.mock('@lib/shadowVaultDb', () => ({
  shadowVault: {
    upsertMessages,
    getMessage: vi.fn().mockResolvedValue(null),
    deleteMessage: vi.fn().mockResolvedValue(undefined),
    savePendingVaultBatch: pendingVaultStore.save,
    listPendingVaultBatches: pendingVaultStore.list,
    deletePendingVaultBatch: pendingVaultStore.remove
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
const updateConversationLastMessage = vi.hoisted(() => vi.fn())
const updateConversationLastMessages = vi.hoisted(() => vi.fn())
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
      updateConversationLastMessage,
      updateConversationLastMessages,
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
  parseReaction: vi.fn(() => state.reactionFor),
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
  decryptMessageObject: vi.fn(async (raw: { content?: string }) => {
    const content = String(raw.content ?? '')
    if (state.decryptDelays[content]) {
      await new Promise((resolve) => setTimeout(resolve, state.decryptDelays[content]))
    }
    state.decryptEvents.push(`decrypted:${content}`)
    return state.decryptedByContent[content] ?? state.decrypted
  }),
  evaluateControlMessage: vi.fn(async () => false),
  createRepliedToForStoryReply: vi.fn()
}))

import { captureAndLog } from '@utils/feedback'
import { recoverPendingVaultBatches, useMessageStore } from '../message'

function decryptedMessage(index: number, content = `halo-${index}`): Message {
  return {
    id: asMessageId(`m-${index}`),
    type: 'USER',
    conversationId: asConversationId('c1'),
    senderId: asUserId('u2'),
    sender: { id: asUserId('u2') },
    content,
    createdAt: new Date(1_700_000_000_000 + index).toISOString(),
    reactions: []
  } as Message
}

function rawMessage(index: number, content = 'A'.repeat(32)): Message {
  return {
    id: asMessageId(`m-${index}`),
    type: 'USER',
    conversationId: asConversationId('c1'),
    senderId: asUserId('u2'),
    content,
    createdAt: new Date(1_700_000_000_000 + index).toISOString(),
    reactions: []
  } as Message
}

describe('incoming message batching', () => {
  beforeEach(() => {
    state.decrypted = null
    state.decryptedByContent = {}
    state.reactionFor = null
    state.decryptEvents = []
    state.decryptDelays = {}
    upsertMessages.mockClear()
    pendingVaultStore.rows.clear()
    pendingVaultStore.save.mockClear()
    pendingVaultStore.list.mockClear()
    pendingVaultStore.remove.mockClear()
    updateConversationLastMessage.mockClear()
    updateConversationLastMessages.mockClear()
    useMessageStore.getState().reset()
  })

  afterEach(() => {
    useMessageStore.getState().reset()
  })

  it('coalesces a burst of 10 messages into one store update and one vault write', async () => {
    let storeUpdates = 0
    const unsubscribe = useMessageStore.subscribe(() => {
      storeUpdates += 1
    })
    try {
      for (let i = 0; i < 10; i += 1) {
        state.decrypted = decryptedMessage(i)
        await useMessageStore.getState().addIncomingMessage('c1', rawMessage(i) as never)
      }

      expect(useMessageStore.getState().messages.c1 ?? []).toHaveLength(0)

      await new Promise((resolve) => setTimeout(resolve, 40))

      const messages = useMessageStore.getState().messages.c1 ?? []
      expect(messages.map((m) => m.id)).toEqual(Array.from({ length: 10 }, (_, i) => `m-${i}`))
      expect(storeUpdates).toBe(1)
      expect(upsertMessages).toHaveBeenCalledTimes(1)
      expect(upsertMessages.mock.calls[0]![0]).toHaveLength(10)
      expect(updateConversationLastMessage).not.toHaveBeenCalled()
      expect(updateConversationLastMessages).toHaveBeenCalledTimes(1)
      const [batchConversationId, batchMessages] = updateConversationLastMessages.mock.calls[0]!
      expect(batchConversationId).toBe('c1')
      expect((batchMessages as Message[]).map((m) => m.id)).toEqual(
        Array.from({ length: 10 }, (_, i) => `m-${i}`)
      )
    } finally {
      unsubscribe()
    }
  })

  it('flushes an isolated buffered message after the coalescing window', async () => {
    vi.useFakeTimers()
    try {
      state.decrypted = decryptedMessage(0, 'fast')
      await useMessageStore.getState().addIncomingMessage('c1', rawMessage(0) as never)
      await vi.advanceTimersByTimeAsync(7)
      expect(useMessageStore.getState().messages.c1 ?? []).toHaveLength(0)

      await vi.advanceTimersByTimeAsync(1)
      expect((useMessageStore.getState().messages.c1 ?? []).map((m) => m.id)).toEqual(['m-0'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('coalesces messages a few milliseconds apart into one store update', async () => {
    vi.useFakeTimers()
    try {
      state.decryptedByContent = {
        p0: decryptedMessage(0, 'p0'),
        p1: decryptedMessage(1, 'p1'),
        p2: decryptedMessage(2, 'p2')
      }
      let storeUpdates = 0
      const unsubscribe = useMessageStore.subscribe(() => {
        storeUpdates += 1
      })
      await useMessageStore.getState().addIncomingMessage('c1', rawMessage(0, 'p0') as never)
      await vi.advanceTimersByTimeAsync(3)
      await useMessageStore.getState().addIncomingMessage('c1', rawMessage(1, 'p1') as never)
      await vi.advanceTimersByTimeAsync(3)
      await useMessageStore.getState().addIncomingMessage('c1', rawMessage(2, 'p2') as never)
      expect(useMessageStore.getState().messages.c1 ?? []).toHaveLength(0)

      await vi.advanceTimersByTimeAsync(14)
      expect((useMessageStore.getState().messages.c1 ?? []).map((m) => m.id)).toEqual([
        'm-0',
        'm-1',
        'm-2'
      ])
      expect(storeUpdates).toBe(1)
      unsubscribe()
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries a failed vault upsert on flush and reports it after the last attempt', async () => {
    vi.useFakeTimers()
    try {
      ;(captureAndLog as ReturnType<typeof vi.fn>).mockClear()
      upsertMessages.mockRejectedValueOnce(new Error('vault down')).mockResolvedValueOnce(undefined)
      state.decrypted = decryptedMessage(0, 'retry')
      await useMessageStore.getState().addIncomingMessage('c1', rawMessage(0) as never)
      await vi.advanceTimersByTimeAsync(8)
      expect(upsertMessages).toHaveBeenCalledTimes(1)
      expect(useMessageStore.getState().messages.c1 ?? []).toHaveLength(1)

      await vi.advanceTimersByTimeAsync(250)
      expect(upsertMessages).toHaveBeenCalledTimes(2)
      expect(upsertMessages.mock.calls[1]![0]).toHaveLength(1)
      expect(captureAndLog).not.toHaveBeenCalled()

      upsertMessages.mockRejectedValue(new Error('vault down'))
      state.decrypted = decryptedMessage(1, 'fails')
      await useMessageStore.getState().addIncomingMessage('c1', rawMessage(1) as never)
      await vi.advanceTimersByTimeAsync(8)
      await vi.advanceTimersByTimeAsync(250 + 1_000 + 5_000)
      expect(upsertMessages).toHaveBeenCalledTimes(6)
      expect(captureAndLog).toHaveBeenCalledTimes(1)
      const failure = useMessageStore.getState().vaultPersistFailures.c1
      expect(failure).toMatchObject({
        conversationId: 'c1',
        messageIds: ['m-1'],
        errorMessage: 'vault down',
        attempts: 4
      })
      expect(typeof failure?.failedAt).toBe('number')

      useMessageStore.getState().clearVaultPersistFailure('c1')
      expect(useMessageStore.getState().vaultPersistFailures.c1).toBeUndefined()
    } finally {
      upsertMessages.mockResolvedValue(undefined)
      vi.useRealTimers()
    }
  })

  it('keeps failed batches durable across reset and recovers them on reopen', async () => {
    vi.useFakeTimers()
    try {
      upsertMessages.mockRejectedValue(new Error('vault down'))
      state.decrypted = decryptedMessage(0, 'queued')
      await useMessageStore.getState().addIncomingMessage('c1', rawMessage(0) as never)
      await vi.advanceTimersByTimeAsync(8)
      expect(pendingVaultStore.rows.size).toBe(1)

      await vi.advanceTimersByTimeAsync(250 + 1_000 + 5_000)
      expect(useMessageStore.getState().vaultPersistFailures.c1?.messageIds).toEqual(['m-0'])

      useMessageStore.getState().reset()
      expect(useMessageStore.getState().vaultPersistFailures).toEqual({})
      expect(pendingVaultStore.rows.size).toBe(1)

      await recoverPendingVaultBatches()
      expect(useMessageStore.getState().vaultPersistFailures.c1?.messageIds).toEqual(['m-0'])
      expect(pendingVaultStore.rows.size).toBe(1)

      upsertMessages.mockResolvedValue(undefined)
      await recoverPendingVaultBatches()
      expect(upsertMessages).toHaveBeenLastCalledWith([
        expect.objectContaining({ id: 'm-0', content: 'queued' })
      ])
      expect(pendingVaultStore.rows.size).toBe(0)
      expect(pendingVaultStore.remove).toHaveBeenCalledTimes(1)
      expect(useMessageStore.getState().vaultPersistFailures).toEqual({})
    } finally {
      upsertMessages.mockResolvedValue(undefined)
      vi.useRealTimers()
    }
  })

  it('retries a durable pending batch after a failed recovery and keeps the failure state', async () => {
    vi.useFakeTimers()
    try {
      pendingVaultStore.rows.set('p-1', {
        id: 'p-1',
        conversationId: 'c1',
        messages: [decryptedMessage(0, 'queued')]
      })
      upsertMessages.mockRejectedValue(new Error('vault down'))

      await recoverPendingVaultBatches()
      expect(pendingVaultStore.rows.has('p-1')).toBe(true)
      expect(pendingVaultStore.remove).not.toHaveBeenCalled()
      expect(useMessageStore.getState().vaultPersistFailures.c1?.attempts).toBe(1)

      await vi.advanceTimersByTimeAsync(1_000)
      await vi.advanceTimersByTimeAsync(0)
      expect(upsertMessages).toHaveBeenCalledTimes(2)
      expect(pendingVaultStore.rows.has('p-1')).toBe(true)
      expect(useMessageStore.getState().vaultPersistFailures.c1?.attempts).toBe(2)

      upsertMessages.mockResolvedValue(undefined)
      await vi.advanceTimersByTimeAsync(2_000)
      await vi.advanceTimersByTimeAsync(0)
      expect(upsertMessages).toHaveBeenCalledTimes(3)
      expect(pendingVaultStore.rows.size).toBe(0)
      expect(pendingVaultStore.remove).toHaveBeenCalledTimes(1)
      expect(useMessageStore.getState().vaultPersistFailures).toEqual({})
    } finally {
      upsertMessages.mockResolvedValue(undefined)
      vi.useRealTimers()
    }
  })

  it('keeps the failure state when another pending batch for the same conversation fails', async () => {
    pendingVaultStore.rows.set('p-ok', {
      id: 'p-ok',
      conversationId: 'c1',
      messages: [decryptedMessage(0, 'ok')]
    })
    pendingVaultStore.rows.set('p-bad', {
      id: 'p-bad',
      conversationId: 'c1',
      messages: [decryptedMessage(1, 'bad')]
    })
    upsertMessages.mockImplementation(async (messages: Message[]) => {
      if (String(messages[0]?.id) === 'm-1') throw new Error('still broken')
    })

    try {
      await recoverPendingVaultBatches()
      expect(pendingVaultStore.rows.has('p-ok')).toBe(false)
      expect(pendingVaultStore.rows.has('p-bad')).toBe(true)
      expect(pendingVaultStore.remove).toHaveBeenCalledTimes(1)
      expect(useMessageStore.getState().vaultPersistFailures.c1).toMatchObject({
        messageIds: ['m-1'],
        errorMessage: 'still broken'
      })
    } finally {
      upsertMessages.mockReset()
      upsertMessages.mockResolvedValue(undefined)
    }
  })

  it('flushes at the max batch size during a burst', async () => {
    for (let i = 0; i < 35; i += 1) {
      state.decryptedByContent[`b${i}`] = decryptedMessage(i, `halo-${i}`)
      await useMessageStore.getState().addIncomingMessage('c1', rawMessage(i, `b${i}`) as never)
    }
    expect(upsertMessages).toHaveBeenCalledTimes(1)
    expect(upsertMessages.mock.calls[0]![0]).toHaveLength(30)

    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(upsertMessages).toHaveBeenCalledTimes(2)
    expect(upsertMessages.mock.calls[1]![0]).toHaveLength(5)
    expect(updateConversationLastMessages).toHaveBeenCalledTimes(2)
  })

  it('flushes pending buffered messages on reset', async () => {
    state.decrypted = decryptedMessage(0, 'reset-flush')
    await useMessageStore.getState().addIncomingMessage('c1', rawMessage(0) as never)
    expect(upsertMessages).not.toHaveBeenCalled()

    useMessageStore.getState().reset()

    expect(upsertMessages).toHaveBeenCalledTimes(1)
    expect(upsertMessages.mock.calls[0]![0]).toHaveLength(1)
  })

  it('flushes buffered messages before applying a reaction to one of them', async () => {
    state.decrypted = decryptedMessage(0, 'hello')
    await useMessageStore.getState().addIncomingMessage('c1', rawMessage(0) as never)

    state.reactionFor = { targetMessageId: 'm-0', emoji: '👍' }
    state.decrypted = {
      ...decryptedMessage(1, 'reaction'),
      id: asMessageId('r-1'),
      type: 'SYSTEM'
    } as Message
    await useMessageStore.getState().addIncomingMessage('c1', rawMessage(1, 'reaction') as never)

    const target = useMessageStore.getState().messages.c1?.find((m) => m.id === 'm-0')
    expect(target).toBeDefined()
    expect(target?.reactions?.some((reaction) => reaction.emoji === '👍')).toBe(true)
  })

  it('flushes a buffered message before applying a receipt to it', async () => {
    state.decrypted = {
      ...decryptedMessage(0, 'mine'),
      senderId: asUserId('u1'),
      sender: { id: asUserId('u1') }
    }
    await useMessageStore.getState().addIncomingMessage('c1', rawMessage(0) as never)
    expect(useMessageStore.getState().messages.c1 ?? []).toHaveLength(0)

    useMessageStore.getState().applyReceivedReceipts('c1', ['m-0'], 'DELIVERED')

    const message = useMessageStore.getState().messages.c1?.find((m) => m.id === 'm-0')
    expect(message?.receipt).toBe('DELIVERED')
  })

  it('flushes a buffered message before an optimistic message is appended', async () => {
    state.decrypted = decryptedMessage(0, 'incoming')
    await useMessageStore.getState().addIncomingMessage('c1', rawMessage(0) as never)

    const optimistic = {
      ...decryptedMessage(1, 'outgoing'),
      id: asMessageId('temp_1'),
      tempId: 1,
      senderId: asUserId('u1'),
      sender: { id: asUserId('u1') },
      optimistic: true
    } as Message
    useMessageStore.getState().addOptimisticMessage('c1', optimistic)

    expect((useMessageStore.getState().messages.c1 ?? []).map((m) => m.id)).toEqual([
      'm-0',
      'temp_1'
    ])

    await new Promise((resolve) => setTimeout(resolve, 40))
    expect((useMessageStore.getState().messages.c1 ?? []).map((m) => m.id)).toEqual([
      'm-0',
      'temp_1'
    ])
  })

  it('serializes two concurrent callers for the same conversation', async () => {
    state.decryptDelays = { first: 20 }
    state.decryptedByContent = {
      first: decryptedMessage(0, 'first'),
      second: decryptedMessage(1, 'second')
    }
    const first = useMessageStore
      .getState()
      .addIncomingMessage('c1', rawMessage(0, 'first') as never)
    const second = useMessageStore
      .getState()
      .addIncomingMessage('c1', rawMessage(1, 'second') as never)
    await Promise.all([first, second])
    await new Promise((resolve) => setTimeout(resolve, 40))

    expect(state.decryptEvents).toEqual(['decrypted:first', 'decrypted:second'])
    expect((useMessageStore.getState().messages.c1 ?? []).map((m) => m.id)).toEqual(['m-0', 'm-1'])
  })
})
