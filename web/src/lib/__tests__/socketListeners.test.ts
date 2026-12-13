import { describe, it, expect, vi, beforeEach } from 'vitest'

const loadMessagesForConversation = vi.fn()
const processOfflineQueue = vi.fn()
let conversations: unknown[] = []

const connectHandlers: Array<() => void> = []
const disconnectHandlers: Array<(reason?: string) => void> = []
const burnerHandlers: Array<(payload: { roomId?: string; ciphertext: string }) => Promise<void> | void> = []
const conversationDeletedHandlers: Array<(data: { id: string; reason?: 'removed' | 'hidden' }) => void> = []
const deletedRemotelyHandlers: Array<(data: { conversationId: string; messageId: string; deletedBy?: string }) => void> = []
const deletedBatchHandlers: Array<(data: { conversationId: string; messageIds: string[] }) => void> = []
const viewedHandlers: Array<(data: { conversationId: string; messageId: string }) => void> = []
const subscriptionHandlers: Array<(data: { tier?: string; expiresAt?: string }) => void> = []
const sessionKeyRequestHandlers: Array<(data: { conversationId: string; sessionId: string; requesterId: string; requesterPqPublicKey?: string; requesterDeviceId?: string }) => void> = []
const transportClientOn = vi.fn((event: string, cb: (arg?: unknown) => void) => {
  if (event === 'connect') connectHandlers.push(cb as () => void)
  else if (event === 'disconnect') disconnectHandlers.push(cb as (reason?: string) => void)
  else if (event === 'burner:receive')
    burnerHandlers.push(cb as (payload: { roomId?: string; ciphertext: string }) => Promise<void> | void)
  else if (event === 'conversation:deleted')
    conversationDeletedHandlers.push(cb as (data: { id: string; reason?: 'removed' | 'hidden' }) => void)
  else if (event === 'message:deleted_remotely')
    deletedRemotelyHandlers.push(cb as (data: { conversationId: string; messageId: string }) => void)
  else if (event === 'message:deleted_batch')
    deletedBatchHandlers.push(cb as (data: { conversationId: string; messageIds: string[] }) => void)
  else if (event === 'message:viewed')
    viewedHandlers.push(cb as (data: { conversationId: string; messageId: string }) => void)
  else if (event === 'subscription_updated')
    subscriptionHandlers.push(cb as (data: { tier?: string }) => void)
  else if (event === 'session:request_key')
    sessionKeyRequestHandlers.push(cb as (data: { conversationId: string; sessionId: string; requesterId: string }) => void)
})

vi.mock('../transportClient', () => ({
  transportClient: { on: transportClientOn, sendEvent: vi.fn() },
  emitSessionKeyRequest: vi.fn(),
}))

let burnerActiveSessions: Record<string, unknown> = {}
const burnerReceiveMessage = vi.fn()
vi.mock('../../store/burner', () => ({
  useBurnerStore: {
    getState: () => ({ activeSessions: burnerActiveSessions, receiveMessage: burnerReceiveMessage }),
  },
}))
const updateMessage = vi.fn()
type LoadedMessage = { id: string; autoDelete?: boolean; content?: string | null }
let messageState: Record<string, LoadedMessage[]> = {}
vi.mock('@store/message', () => ({
  useMessageStore: {
    getState: () => ({
      loadMessagesForConversation,
      processOfflineQueue,
      updateMessage,
      messages: messageState,
    }),
  },
}))
const removeConversation = vi.fn()
vi.mock('@store/conversation', () => ({
  useConversationStore: { getState: () => ({ conversations, removeConversation }), subscribe: () => () => {} },
}))
const updateSubscription = vi.fn()
vi.mock('@store/auth', () => ({
  useAuthStore: { getState: () => ({ updateSubscription, logout: vi.fn() }) },
}))

const fulfillKeyRequest = vi.fn(async () => {})
vi.mock('../../utils/crypto', () => ({ fulfillKeyRequest }))
vi.mock('@store/connection', () => ({
  useConnectionStore: { getState: () => ({ setStatus: vi.fn() }) },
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
  subscriptionHandlers.length = 0
  sessionKeyRequestHandlers.length = 0
  updateMessage.mockReset()
  messageState = {}
  updateSubscription.mockReset()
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
    expect(loadMessagesForConversation).toHaveBeenCalledWith('c1')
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
    expect(loadMessagesForConversation).toHaveBeenCalledWith('c2')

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

    conversations = [{ id: 'c1', isGroup: false }, { id: 'c2', isGroup: false }]
    loadMessagesForConversation.mockImplementation((id: string) => {
      if (id === 'c1') return Promise.reject(new Error('network glitch'))
      return Promise.resolve()
    })

    await socketListeners.doSyncMessages()
    expect(loadMessagesForConversation).toHaveBeenCalledTimes(2)

    expect(socketListeners.syncCompleted).toBe(false)

    loadMessagesForConversation.mockResolvedValue(undefined)
    await vi.advanceTimersByTimeAsync(5000)
    expect(loadMessagesForConversation).toHaveBeenCalledWith('c1')
    expect(loadMessagesForConversation).toHaveBeenCalledWith('c2')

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
      () => new Promise<void>((resolve) => { releaseFirst = resolve })
    )

    const first = socketListeners.doSyncMessages()
    await socketListeners.doSyncMessages()
    releaseFirst()
    await first
    expect(loadMessagesForConversation).toHaveBeenCalledTimes(1)
  })
})

describe('socketListeners robustness (ROBUSTNESS 2026-10-06)', () => {
  it('mematikan poll chain koneksi lama saat disconnect, dan sync jalan lagi saat reconnect', async () => {
    const socketListeners = await loadModule()
    socketListeners.initSocketListeners()
    connectHandlers.forEach((h) => h())

    disconnectHandlers.forEach((h) => h())
    conversations = [{ id: 'c1', isGroup: false }]
    await vi.advanceTimersByTimeAsync(60000)
    expect(loadMessagesForConversation).not.toHaveBeenCalled()

    connectHandlers.forEach((h) => h())
    await vi.advanceTimersByTimeAsync(300)
    expect(loadMessagesForConversation).toHaveBeenCalledWith('c1')
  })

  it('membatasi failure retry 5s maksimal 3× per siklus koneksi (tidak loop selamanya)', async () => {
    const socketListeners = await loadModule()
    socketListeners.initSocketListeners()
    connectHandlers.forEach((h) => h())
    conversations = [{ id: 'c1', isGroup: false }, { id: 'c2', isGroup: false }]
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

describe('conversation:deleted — kick vs hapus lokal (BUGFIX 2026-10-18)', () => {
  it("reason 'removed' mempertahankan riwayat (pesan + kunci era)", async () => {
    const socketListeners = await loadModule()
    socketListeners.initSocketListeners()
    conversationDeletedHandlers[0]!({ id: 'g1', reason: 'removed' })
    expect(removeConversation).toHaveBeenCalledWith('g1', { preserveHistory: true })
  })

  it("reason 'hidden' menghapus riwayat seperti biasa", async () => {
    const socketListeners = await loadModule()
    socketListeners.initSocketListeners()
    conversationDeletedHandlers[0]!({ id: 'c2', reason: 'hidden' })
    expect(removeConversation).toHaveBeenCalledWith('c2', { preserveHistory: false })
  })

  it('server lama tanpa reason = perilaku lama (hapus riwayat)', async () => {
    const socketListeners = await loadModule()
    socketListeners.initSocketListeners()
    conversationDeletedHandlers[0]!({ id: 'c3' })
    expect(removeConversation).toHaveBeenCalledWith('c3', { preserveHistory: false })
  })
})

describe('event server yang sebelumnya tanpa listener (GAP 2026-10-18)', () => {
  async function initHandlers() {
    const socketListeners = await loadModule()
    socketListeners.initSocketListeners()
  }

  it('message:deleted_remotely menandai pesan peer yang di-unsend sebagai terhapus', async () => {
    await initHandlers()
    deletedRemotelyHandlers[0]!({ conversationId: 'c1', messageId: 'm1', deletedBy: 'u2' })
    expect(updateMessage).toHaveBeenCalledWith('c1', 'm1', { isDeletedLocal: true, content: null })
  })

  it('message:deleted_batch menghapus pesan timer yang kedaluwarsa (dan mengabaikan id non-string)', async () => {
    messageState = {
      c1: [
        { id: 'm1', autoDelete: true },
        { id: 'm2', autoDelete: true },
      ],
    }
    await initHandlers()
    deletedBatchHandlers[0]!({ conversationId: 'c1', messageIds: ['m1', 'm2', 42 as unknown as string] })
    expect(updateMessage).toHaveBeenCalledTimes(2)
    expect(updateMessage).toHaveBeenNthCalledWith(1, 'c1', 'm1', { isDeletedLocal: true, content: null })
    expect(updateMessage).toHaveBeenNthCalledWith(2, 'c1', 'm2', { isDeletedLocal: true, content: null })
  })

  it('message:deleted_batch TIDAK mem-blank pesan biasa yang salinan servernya dibuang (retensi/READ grace)', async () => {
    messageState = {
      c1: [
        { id: 'biasa-lama', content: 'halo' },
        { id: 'timer', autoDelete: true },
      ],
    }
    await initHandlers()
    deletedBatchHandlers[0]!({ conversationId: 'c1', messageIds: ['biasa-lama', 'timer', 'tidak-dimuat'] })
    expect(updateMessage).toHaveBeenCalledTimes(1)
    expect(updateMessage).toHaveBeenCalledWith('c1', 'timer', { isDeletedLocal: true, content: null })
  })

  it('message:deleted_batch mengabaikan payload cacat tanpa melempar', async () => {
    await initHandlers()
    expect(() => deletedBatchHandlers[0]!({ conversationId: '', messageIds: undefined as unknown as string[] })).not.toThrow()
    expect(updateMessage).not.toHaveBeenCalled()
  })

  it('message:viewed menandai view-once yang sudah dibuka peer sebagai hilang', async () => {
    await initHandlers()
    viewedHandlers[0]!({ conversationId: 'c1', messageId: 'm9' })
    expect(updateMessage).toHaveBeenCalledWith('c1', 'm9', { isDeletedLocal: true, content: null })
  })

  it('subscription_updated memperbarui tier tanpa menunggu refetch profil', async () => {
    await initHandlers()
    subscriptionHandlers[0]!({ tier: 'SUBSCRIBER', expiresAt: '2026-12-01T00:00:00.000Z' })
    expect(updateSubscription).toHaveBeenCalledWith('SUBSCRIBER')
  })

  it('subscription_updated tanpa tier diabaikan', async () => {
    await initHandlers()
    subscriptionHandlers[0]!({})
    expect(updateSubscription).not.toHaveBeenCalled()
  })

  it('session:request_key dari server (PQ-only) memicu fulfillKeyRequest', async () => {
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

  it('session:request_key tanpa PQ public key peminta dilewati (bukan error)', async () => {
    await initHandlers()
    sessionKeyRequestHandlers[0]!({ conversationId: 'c1', sessionId: 's1', requesterId: 'u2', requesterDeviceId: 'd2' })
    for (let i = 0; i < 10; i++) await Promise.resolve()
    expect(fulfillKeyRequest).not.toHaveBeenCalled()
  })
})

describe('burner:receive routing (ROBUSTNESS 2026-10-06)', () => {
  async function initAndGetHandler() {
    const socketListeners = await loadModule()
    socketListeners.initSocketListeners()
    return burnerHandlers[0]!
  }

  it('memakai roomId dari payload kapan pun tersedia', async () => {
    const handler = await initAndGetHandler()
    burnerActiveSessions = { a: {}, b: {} }

    await handler({ roomId: 'b', ciphertext: 'x' })

    expect(burnerReceiveMessage).toHaveBeenCalledWith('b', 'x')
  })

  it('fallback ke sesi pertama hanya bila tepat satu sesi aktif', async () => {
    const handler = await initAndGetHandler()
    burnerActiveSessions = { only: {} }

    await handler({ ciphertext: 'x' })

    expect(burnerReceiveMessage).toHaveBeenCalledWith('only', 'x')
  })

  it('drop pesan tanpa roomId saat routing ambigu (>1 sesi)', async () => {
    const handler = await initAndGetHandler()
    burnerActiveSessions = { a: {}, b: {} }

    await handler({ ciphertext: 'x' })

    expect(burnerReceiveMessage).not.toHaveBeenCalled()
  })

  it('drop pesan tanpa roomId saat tidak ada sesi aktif', async () => {
    const handler = await initAndGetHandler()

    await handler({ ciphertext: 'x' })

    expect(burnerReceiveMessage).not.toHaveBeenCalled()
  })
})
