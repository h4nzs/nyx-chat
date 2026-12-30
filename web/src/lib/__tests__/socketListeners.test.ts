// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest'

const loadMessagesForConversation = vi.fn()
const processOfflineQueue = vi.fn()
let conversations: unknown[] = []

const connectHandlers: Array<() => void> = []
const disconnectHandlers: Array<(reason?: string) => void> = []
const burnerHandlers: Array<
  (payload: { roomId?: string; ciphertext: string }) => Promise<void> | void
> = []
const conversationDeletedHandlers: Array<
  (data: { id: string; reason?: 'removed' | 'hidden' }) => void
> = []
const deletedRemotelyHandlers: Array<
  (data: { conversationId: string; messageId: string; deletedBy?: string }) => void
> = []
const deletedBatchHandlers: Array<
  (data: { conversationId: string; messageIds: string[] }) => void
> = []
const viewedHandlers: Array<(data: { conversationId: string; messageId: string }) => void> = []
const messageNewHandlers: Array<(payload: unknown) => void> = []
const sessionKeyRequestHandlers: Array<
  (data: {
    conversationId: string
    sessionId: string
    requesterId: string
    requesterPqPublicKey?: string
    requesterDeviceId?: string
  }) => void
> = []
const transportClientOn = vi.fn((event: string, cb: (arg?: unknown) => void) => {
  if (event === 'connect') connectHandlers.push(cb as () => void)
  else if (event === 'disconnect') disconnectHandlers.push(cb as (reason?: string) => void)
  else if (event === 'burner:receive')
    burnerHandlers.push(
      cb as (payload: { roomId?: string; ciphertext: string }) => Promise<void> | void
    )
  else if (event === 'conversation:deleted')
    conversationDeletedHandlers.push(
      cb as (data: { id: string; reason?: 'removed' | 'hidden' }) => void
    )
  else if (event === 'message:deleted_remotely')
    deletedRemotelyHandlers.push(
      cb as (data: { conversationId: string; messageId: string }) => void
    )
  else if (event === 'message:deleted_batch')
    deletedBatchHandlers.push(
      cb as (data: { conversationId: string; messageIds: string[] }) => void
    )
  else if (event === 'message:viewed')
    viewedHandlers.push(cb as (data: { conversationId: string; messageId: string }) => void)
  else if (event === 'message:new') messageNewHandlers.push(cb as (payload: unknown) => void)
  else if (event === 'session:request_key')
    sessionKeyRequestHandlers.push(
      cb as (data: { conversationId: string; sessionId: string; requesterId: string }) => void
    )
})

vi.mock('../transportClient', () => ({
  transportClient: { on: transportClientOn, sendEvent: vi.fn() },
  emitSessionKeyRequest: vi.fn()
}))

let burnerActiveSessions: Record<string, unknown> = {}
const burnerReceiveMessage = vi.fn()
vi.mock('../../store/burner', () => ({
  useBurnerStore: {
    getState: () => ({ activeSessions: burnerActiveSessions, receiveMessage: burnerReceiveMessage })
  }
}))
const updateMessage = vi.fn()
const addIncomingMessage = vi.fn()
type LoadedMessage = { id: string; autoDelete?: boolean; content?: string | null }
let messageState: Record<string, LoadedMessage[]> = {}
vi.mock('@store/message', () => ({
  useMessageStore: {
    getState: () => ({
      loadMessagesForConversation,
      processOfflineQueue,
      updateMessage,
      addIncomingMessage,
      messages: messageState
    })
  }
}))
const removeConversation = vi.fn()
const updateConversationLastMessage = vi.fn()
vi.mock('@store/conversation', () => ({
  useConversationStore: {
    getState: () => ({ conversations, removeConversation, updateConversationLastMessage }),
    subscribe: () => () => {}
  }
}))

const inboundEnvelopeStore = new Map<string, unknown>()
const saveInboundEnvelope = vi.fn(async (id: string, raw: unknown) => {
  inboundEnvelopeStore.set(id, raw)
})
const deleteInboundEnvelope = vi.fn(async (id: string) => {
  inboundEnvelopeStore.delete(id)
})
const listInboundEnvelopes = vi.fn(async () =>
  [...inboundEnvelopeStore.entries()].map(([id, raw]) => ({ id, raw }))
)
vi.mock('../inboundEnvelopeCache', () => ({
  saveInboundEnvelope,
  deleteInboundEnvelope,
  listInboundEnvelopes
}))
vi.mock('@store/auth', () => ({
  useAuthStore: { getState: () => ({ logout: vi.fn() }) }
}))

const fulfillKeyRequest = vi.fn(async () => {})
vi.mock('../../utils/crypto', () => ({ fulfillKeyRequest }))
vi.mock('@store/connection', () => ({
  useConnectionStore: { getState: () => ({ setStatus: vi.fn() }) }
}))
vi.mock('@store/presence', () => ({ usePresenceStore: { getState: () => ({}) } }))

beforeEach(() => {
  vi.resetModules()
  loadMessagesForConversation.mockReset()
  processOfflineQueue.mockReset()
  conversations = []
  connectHandlers.length = 0
  disconnectHandlers.length = 0
  burnerHandlers.length = 0
  conversationDeletedHandlers.length = 0
  deletedRemotelyHandlers.length = 0
  deletedBatchHandlers.length = 0
  viewedHandlers.length = 0
  messageNewHandlers.length = 0
  sessionKeyRequestHandlers.length = 0
  updateMessage.mockReset()
  addIncomingMessage.mockReset()
  updateConversationLastMessage.mockReset()
  inboundEnvelopeStore.clear()
  saveInboundEnvelope.mockClear()
  deleteInboundEnvelope.mockClear()
  listInboundEnvelopes.mockClear()
  messageState = {}
  fulfillKeyRequest.mockReset()
  fulfillKeyRequest.mockImplementation(async () => {})
  burnerActiveSessions = {}
  burnerReceiveMessage.mockReset()
  removeConversation.mockReset()
  vi.useFakeTimers()
})

async function loadModule() {
  const mod = await import('../socketListeners')
  mod.resetSocketSyncForTests()
  return mod
}

describe('socketListeners offline sync retry (FIX 2)', () => {
  it('schedules a single delayed retry after 8 failed polls, then syncs when conversations arrive', async () => {
    const socketListeners = await loadModule()
    socketListeners.initSocketListeners()
    connectHandlers.forEach((h) => h())

    await vi.advanceTimersByTimeAsync(300 + 8 * 500)
    expect(loadMessagesForConversation).not.toHaveBeenCalled()

    conversations = [{ id: 'c1', isGroup: false }]
    await vi.advanceTimersByTimeAsync(15000)
    expect(loadMessagesForConversation).toHaveBeenCalledWith('c1', { refreshRequest: false })
  })

  it('does not loop infinitely after the bounded backoff retries also fail', async () => {
    const socketListeners = await loadModule()
    socketListeners.initSocketListeners()
    connectHandlers.forEach((h) => h())

    await vi.advanceTimersByTimeAsync(300 + 8 * 500)
    await vi.advanceTimersByTimeAsync(15000 + 30000 + 60000)
    expect(loadMessagesForConversation).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(120000)
    expect(loadMessagesForConversation).not.toHaveBeenCalled()
  })

  it('supersedes the pending retry when a real sync starts first', async () => {
    const socketListeners = await loadModule()
    socketListeners.initSocketListeners()
    connectHandlers.forEach((h) => h())

    await vi.advanceTimersByTimeAsync(300 + 8 * 500)
    expect(loadMessagesForConversation).not.toHaveBeenCalled()

    conversations = [{ id: 'c2', isGroup: false }]
    await socketListeners.doSyncMessages()
    expect(loadMessagesForConversation).toHaveBeenCalledWith('c2', { refreshRequest: false })

    await vi.advanceTimersByTimeAsync(15000)
    expect(loadMessagesForConversation).toHaveBeenCalledTimes(1)
  })

  it('uses escalating backoff 15s → 30s → 60s when conversations stay empty (FIX 4)', async () => {
    const socketListeners = await loadModule()
    socketListeners.initSocketListeners()
    connectHandlers.forEach((h) => h())

    await vi.advanceTimersByTimeAsync(300 + 8 * 500)
    expect(loadMessagesForConversation).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(15000)
    expect(loadMessagesForConversation).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(30000)
    expect(loadMessagesForConversation).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(60000)
    expect(loadMessagesForConversation).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(120000)
    expect(loadMessagesForConversation).not.toHaveBeenCalled()
  })
})

describe('doSyncMessages failure retry (FIX 3)', () => {
  it('does NOT set syncCompleted when a conversation sync fails, and retries once after 5s', async () => {
    const socketListeners = await loadModule()
    socketListeners.initSocketListeners()

    conversations = [
      { id: 'c1', isGroup: false },
      { id: 'c2', isGroup: false }
    ]
    loadMessagesForConversation.mockImplementation((id: string) => {
      if (id === 'c1') return Promise.reject(new Error('network glitch'))
      return Promise.resolve()
    })

    await socketListeners.doSyncMessages()
    expect(loadMessagesForConversation).toHaveBeenCalledTimes(2)

    expect(socketListeners.syncCompleted).toBe(false)

    loadMessagesForConversation.mockResolvedValue(undefined)
    await vi.advanceTimersByTimeAsync(5000)
    expect(loadMessagesForConversation).toHaveBeenCalledWith('c1', { refreshRequest: false })
    expect(loadMessagesForConversation).toHaveBeenCalledWith('c2', { refreshRequest: false })

    expect(socketListeners.syncCompleted).toBe(true)
    const callsAfterFirstRetry = loadMessagesForConversation.mock.calls.length
    await vi.advanceTimersByTimeAsync(60000)
    expect(loadMessagesForConversation.mock.calls.length).toBe(callsAfterFirstRetry)
  })

  it('sets syncCompleted when all conversations sync successfully (no failure retry)', async () => {
    const socketListeners = await loadModule()
    socketListeners.initSocketListeners()

    conversations = [{ id: 'c1', isGroup: false }]
    loadMessagesForConversation.mockResolvedValue(undefined)

    await socketListeners.doSyncMessages()
    expect(socketListeners.syncCompleted).toBe(true)

    const calls = loadMessagesForConversation.mock.calls.length
    await vi.advanceTimersByTimeAsync(60000)
    expect(loadMessagesForConversation.mock.calls.length).toBe(calls)
  })

  it('prevents overlapping syncs via the syncInProgress guard', async () => {
    const socketListeners = await loadModule()
    socketListeners.initSocketListeners()

    conversations = [{ id: 'c1', isGroup: false }]
    let releaseFirst: () => void = () => {}
    loadMessagesForConversation.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseFirst = resolve
        })
    )

    const first = socketListeners.doSyncMessages()
    await socketListeners.doSyncMessages()
    releaseFirst()
    await first
    expect(loadMessagesForConversation).toHaveBeenCalledTimes(1)
  })
})

describe('socketListeners robustness (ROBUSTNESS 2026-10-06)', () => {
  it('stops polling the old connection chain on disconnect, and sync runs again on reconnect', async () => {
    const socketListeners = await loadModule()
    socketListeners.initSocketListeners()
    connectHandlers.forEach((h) => h())

    disconnectHandlers.forEach((h) => h())
    conversations = [{ id: 'c1', isGroup: false }]
    await vi.advanceTimersByTimeAsync(60000)
    expect(loadMessagesForConversation).not.toHaveBeenCalled()

    connectHandlers.forEach((h) => h())
    await vi.advanceTimersByTimeAsync(300)
    expect(loadMessagesForConversation).toHaveBeenCalledWith('c1', { refreshRequest: false })
  })

  it('limits the 5s retry failure to at most 3× per connection cycle (no infinite loop)', async () => {
    const socketListeners = await loadModule()
    socketListeners.initSocketListeners()
    connectHandlers.forEach((h) => h())
    conversations = [
      { id: 'c1', isGroup: false },
      { id: 'c2', isGroup: false }
    ]
    loadMessagesForConversation.mockRejectedValue(new Error('server unreachable'))

    await vi.advanceTimersByTimeAsync(300)
    expect(loadMessagesForConversation).toHaveBeenCalledTimes(2)
    expect(socketListeners.syncCompleted).toBe(false)

    await vi.advanceTimersByTimeAsync(5000)
    await vi.advanceTimersByTimeAsync(5000)
    await vi.advanceTimersByTimeAsync(5000)
    expect(loadMessagesForConversation).toHaveBeenCalledTimes(8)

    await vi.advanceTimersByTimeAsync(120000)
    expect(loadMessagesForConversation).toHaveBeenCalledTimes(8)
  })
})

describe('conversation:deleted — kick vs local delete (BUGFIX 2026-10-18)', () => {
  it("reason 'removed' keeps history (messages + era keys)", async () => {
    const socketListeners = await loadModule()
    socketListeners.initSocketListeners()
    conversationDeletedHandlers[0]!({ id: 'g1', reason: 'removed' })
    expect(removeConversation).toHaveBeenCalledWith('g1', { preserveHistory: true })
  })

  it("reason 'hidden' deletes history as usual", async () => {
    const socketListeners = await loadModule()
    socketListeners.initSocketListeners()
    conversationDeletedHandlers[0]!({ id: 'c2', reason: 'hidden' })
    expect(removeConversation).toHaveBeenCalledWith('c2', { preserveHistory: false })
  })

  it('old server without reason = old behaviour (delete history)', async () => {
    const socketListeners = await loadModule()
    socketListeners.initSocketListeners()
    conversationDeletedHandlers[0]!({ id: 'c3' })
    expect(removeConversation).toHaveBeenCalledWith('c3', { preserveHistory: false })
  })
})

describe('server events that previously had no listener (GAP 2026-10-18)', () => {
  async function initHandlers() {
    const socketListeners = await loadModule()
    socketListeners.initSocketListeners()
  }

  async function flushConversationQueue() {
    await Promise.resolve()
    await Promise.resolve()
  }

  it('message:deleted_remotely marks an unsent peer message as deleted', async () => {
    await initHandlers()
    deletedRemotelyHandlers[0]!({ conversationId: 'c1', messageId: 'm1', deletedBy: 'u2' })
    await flushConversationQueue()
    expect(updateMessage).toHaveBeenCalledWith('c1', 'm1', { isDeletedLocal: true, content: null })
  })

  it('message:deleted_batch deletes expired timer messages (and ignores non-string ids)', async () => {
    messageState = {
      c1: [
        { id: 'm1', autoDelete: true },
        { id: 'm2', autoDelete: true }
      ]
    }
    await initHandlers()
    deletedBatchHandlers[0]!({
      conversationId: 'c1',
      messageIds: ['m1', 'm2', 42 as unknown as string]
    })
    await flushConversationQueue()
    expect(updateMessage).toHaveBeenCalledTimes(2)
    expect(updateMessage).toHaveBeenNthCalledWith(1, 'c1', 'm1', {
      isDeletedLocal: true,
      content: null
    })
    expect(updateMessage).toHaveBeenNthCalledWith(2, 'c1', 'm2', {
      isDeletedLocal: true,
      content: null
    })
  })

  it('message:deleted_batch does NOT blank regular messages whose server copy was dropped (retention/READ grace)', async () => {
    messageState = {
      c1: [
        { id: 'regular-old', content: 'halo' },
        { id: 'timer', autoDelete: true }
      ]
    }
    await initHandlers()
    deletedBatchHandlers[0]!({
      conversationId: 'c1',
      messageIds: ['regular-old', 'timer', 'not-loaded']
    })
    await flushConversationQueue()
    expect(updateMessage).toHaveBeenCalledTimes(1)
    expect(updateMessage).toHaveBeenCalledWith('c1', 'timer', {
      isDeletedLocal: true,
      content: null
    })
  })

  it('message:deleted_batch ignores malformed payloads without throwing', async () => {
    await initHandlers()
    expect(() =>
      deletedBatchHandlers[0]!({ conversationId: '', messageIds: undefined as unknown as string[] })
    ).not.toThrow()
    expect(updateMessage).not.toHaveBeenCalled()
  })

  it('message:viewed marks a view-once already opened by the peer as opened', async () => {
    await initHandlers()
    viewedHandlers[0]!({ conversationId: 'c1', messageId: 'm9' })
    await flushConversationQueue()
    expect(updateMessage).toHaveBeenCalledWith('c1', 'm9', {
      isViewed: true,
      viewOnceState: 'opened'
    })
  })

  it('session:request_key from the server (PQ-only) triggers fulfillKeyRequest', async () => {
    vi.useRealTimers()
    await initHandlers()
    sessionKeyRequestHandlers[0]!({
      conversationId: 'c1',
      sessionId: 's1',
      requesterId: 'u2',
      requesterPqPublicKey: 'pq-b64',
      requesterDeviceId: 'd2'
    })
    await vi.waitFor(() => expect(fulfillKeyRequest).toHaveBeenCalled(), { timeout: 2000 })
    expect(fulfillKeyRequest).toHaveBeenCalledWith({
      conversationId: 'c1',
      sessionId: 's1',
      requesterId: 'u2',
      requesterPqPublicKey: 'pq-b64'
    })
  })

  it("session:request_key without the requester's PQ public key is skipped (not an error)", async () => {
    await initHandlers()
    sessionKeyRequestHandlers[0]!({
      conversationId: 'c1',
      sessionId: 's1',
      requesterId: 'u2',
      requesterDeviceId: 'd2'
    })
    for (let i = 0; i < 10; i++) await Promise.resolve()
    expect(fulfillKeyRequest).not.toHaveBeenCalled()
  })
})

describe('inbound envelope cache', () => {
  const rawEnvelope = {
    id: 'm1',
    type: 'USER' as const,
    conversationId: 'c1',
    senderId: 'u2',
    content: 'ciphertext-A',
    createdAt: '2026-01-01T00:00:00.000Z'
  }

  it('seals the raw envelope before decrypting and removes it after success', async () => {
    vi.useRealTimers()
    const socketListeners = await loadModule()
    socketListeners.initSocketListeners()
    addIncomingMessage.mockResolvedValueOnce({
      id: 'm1',
      conversationId: 'c1',
      content: 'hello',
      reactions: []
    })

    messageNewHandlers[0]!(rawEnvelope)
    await vi.waitFor(() => expect(deleteInboundEnvelope).toHaveBeenCalledWith('m1'), {
      timeout: 2000
    })

    expect(saveInboundEnvelope).toHaveBeenCalledWith('m1', expect.objectContaining({ id: 'm1' }))
    expect(saveInboundEnvelope.mock.invocationCallOrder[0]).toBeLessThan(
      addIncomingMessage.mock.invocationCallOrder[0]!
    )
    expect(updateConversationLastMessage).toHaveBeenCalledTimes(1)
  })

  it('keeps an undecrypted envelope cached and replays it later', async () => {
    vi.useRealTimers()
    const socketListeners = await loadModule()
    socketListeners.initSocketListeners()
    addIncomingMessage.mockResolvedValueOnce({
      id: 'm1',
      conversationId: 'c1',
      content: 'waiting_for_key',
      reactions: []
    })

    messageNewHandlers[0]!(rawEnvelope)
    await vi.waitFor(() => expect(addIncomingMessage).toHaveBeenCalledTimes(1), { timeout: 2000 })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(deleteInboundEnvelope).not.toHaveBeenCalled()
    expect(inboundEnvelopeStore.has('m1')).toBe(true)

    addIncomingMessage.mockResolvedValueOnce({
      id: 'm1',
      conversationId: 'c1',
      content: 'hello',
      reactions: []
    })
    await socketListeners.replayCachedInboundEnvelopes()
    expect(addIncomingMessage).toHaveBeenCalledTimes(2)
    expect(deleteInboundEnvelope).toHaveBeenCalledWith('m1')
    expect(inboundEnvelopeStore.has('m1')).toBe(false)
  })
})

describe('burner:receive routing (ROBUSTNESS 2026-10-06)', () => {
  async function initAndGetHandler() {
    const socketListeners = await loadModule()
    socketListeners.initSocketListeners()
    return burnerHandlers[0]!
  }

  it('uses roomId from the payload whenever available', async () => {
    const handler = await initAndGetHandler()
    burnerActiveSessions = { a: {}, b: {} }

    await handler({ roomId: 'b', ciphertext: 'x' })

    expect(burnerReceiveMessage).toHaveBeenCalledWith('b', 'x')
  })

  it('falls back to the first session only when exactly one session is active', async () => {
    const handler = await initAndGetHandler()
    burnerActiveSessions = { only: {} }

    await handler({ ciphertext: 'x' })

    expect(burnerReceiveMessage).toHaveBeenCalledWith('only', 'x')
  })

  it('drops a message without roomId when routing is ambiguous (>1 session)', async () => {
    const handler = await initAndGetHandler()
    burnerActiveSessions = { a: {}, b: {} }

    await handler({ ciphertext: 'x' })

    expect(burnerReceiveMessage).not.toHaveBeenCalled()
  })

  it('drops a message without roomId when no session is active', async () => {
    const handler = await initAndGetHandler()

    await handler({ ciphertext: 'x' })

    expect(burnerReceiveMessage).not.toHaveBeenCalled()
  })
})
