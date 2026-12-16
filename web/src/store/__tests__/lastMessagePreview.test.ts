// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@utils/crypto', () => ({
  encryptMessage: vi.fn().mockResolvedValue({ ciphertext: 'ct', mk: undefined }),
  encryptGroupMetadata: vi.fn().mockResolvedValue('meta'),
  decryptGroupMetadata: vi.fn().mockResolvedValue(null),
  forceRotateGroupSenderKey: vi.fn().mockResolvedValue(undefined),
  ensureGroupSession: vi.fn().mockResolvedValue(undefined),
  checkAndRefillOneTimePreKeys: vi.fn()
}))
vi.mock('@lib/api', () => ({ api: vi.fn().mockResolvedValue([]), authFetch: vi.fn() }))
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
vi.mock('../auth', () => ({
  useAuthStore: {
    getState: () => ({ user: { id: 'me' }, loginGeneration: 0 }),
    setState: vi.fn(),
    subscribe: vi.fn()
  }
}))
vi.mock('react-hot-toast', () => ({
  default: { error: vi.fn(), success: vi.fn(), loading: vi.fn() }
}))
vi.mock('@utils/feedback', () => ({ captureAndLog: vi.fn() }))
vi.mock('../../i18n', () => ({ default: { t: (k: string) => k } }))
vi.mock('@lib/shadowVaultDb', () => ({
  shadowVault: {
    saveConversation: vi.fn().mockResolvedValue(undefined),
    getMessagesByConversation: vi.fn().mockResolvedValue([])
  }
}))

import { useConversationStore } from '../conversation'
import { asConversationId, asMessageId, asUserId } from '@nyx/shared'
import type { Conversation, Message } from '@nyx/shared'

const convId = asConversationId('conv-preview')
const { shadowVault } = await import('@lib/shadowVaultDb')

function findConv(): Conversation {
  return useConversationStore.getState().conversations.find((c) => c.id === convId)!
}

function makeMessage(id: string, content: string, seq: number, senderId = 'peer'): Message {
  return {
    id: asMessageId(id),
    conversationId: convId,
    senderId: asUserId(senderId),
    createdAt: new Date(Date.UTC(2026, 0, 1, 10, 0, seq)).toISOString(),
    seq,
    content,
    reactions: []
  } as Message
}

function controlPayload(type: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type, ...extra })
}

describe('chat list preview — control messages must not overwrite it', () => {
  beforeEach(() => {
    useConversationStore.setState({
      conversations: [
        {
          id: convId,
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
  })

  it('a real message fills the preview', () => {
    useConversationStore
      .getState()
      .updateConversationLastMessage(convId, makeMessage('real', 'halo', 1))
    expect(findConv().lastMessage?.preview).toBe('halo')
    expect(findConv().unreadCount).toBe(1)
  })

  it('CALL_INIT / GHOST_SYNC after a real message → preview is NOT emptied, unread does not rise', () => {
    useConversationStore
      .getState()
      .updateConversationLastMessage(convId, makeMessage('real-2', 'halo', 10))

    useConversationStore
      .getState()
      .updateConversationLastMessage(
        convId,
        makeMessage('call', controlPayload('CALL_INIT', { key: 'k' }), 11)
      )
    useConversationStore
      .getState()
      .updateConversationLastMessage(convId, makeMessage('ghost', controlPayload('GHOST_SYNC'), 12))

    const conv = findConv()
    expect(conv.lastMessage?.id).toBe('real-2')
    expect(conv.lastMessage?.preview).toBe('halo')
    expect(conv.unreadCount).toBe(1)
  })

  it('PROFILE_SYNC does not leak JSON payload to the chat list', () => {
    useConversationStore
      .getState()
      .updateConversationLastMessage(convId, makeMessage('real', 'halo', 1))
    useConversationStore
      .getState()
      .updateConversationLastMessage(
        convId,
        makeMessage('profile', controlPayload('PROFILE_SYNC', { profileKey: 'SECRET' }), 2)
      )

    const conv = findConv()
    expect(conv.lastMessage?.id).toBe('real')
    expect(JSON.stringify(conv.lastMessage)).not.toContain('SECRET')
  })

  it('UNSEND on a preview message → preview is recomputed via force (not a control payload)', () => {
    useConversationStore
      .getState()
      .updateConversationLastMessage(convId, makeMessage('real', 'halo', 1))
    useConversationStore
      .getState()
      .updateConversationLastMessage(
        convId,
        makeMessage('unsend', controlPayload('UNSEND', { targetMessageId: 'real' }), 2)
      )
    expect(findConv().lastMessage?.id).toBe('real')

    useConversationStore.getState().forceConversationLastMessage(convId, null)
    expect(findConv().lastMessage).toBeNull()
  })

  it('forceConversationLastMessage rejects control messages (never become a preview)', () => {
    useConversationStore
      .getState()
      .forceConversationLastMessage(convId, makeMessage('ghost', controlPayload('GHOST_SYNC'), 5))
    expect(findConv().lastMessage).toBeNull()
  })

  it('message "silent" text type still becomes the preview (it is visible)', () => {
    useConversationStore
      .getState()
      .updateConversationLastMessage(
        convId,
        makeMessage('silent-text', controlPayload('silent', { text: 'psst' }), 1)
      )
    expect(findConv().lastMessage?.preview).toBe('psst')
  })
})

describe('chat list preview — messages that arrive before their conversation exists', () => {
  beforeEach(() => {
    useConversationStore.setState({ conversations: [], activeId: null } as never)
  })

  it('the preview is stored and used when conversation:new arrives (not lost until sync)', async () => {
    const incoming = makeMessage('first', 'first message', 1)

    useConversationStore.getState().updateConversationLastMessage(convId, incoming)
    expect(useConversationStore.getState().conversations).toHaveLength(0)

    void useConversationStore.getState().addOrUpdateConversation({
      id: convId,
      isGroup: false,
      participants: [
        { id: asUserId('me'), role: 'MEMBER' },
        { id: asUserId('peer'), role: 'MEMBER' }
      ],
      lastMessage: null,
      unreadCount: 0
    } as unknown as Conversation)

    const conv = useConversationStore.getState().conversations.find((c) => c.id === convId)!
    expect(conv.lastMessage?.id).toBe('first')
    expect(conv.lastMessage?.preview).toBe('first message')
    await vi.waitFor(() => expect(shadowVault.saveConversation).toHaveBeenCalled())
  })
})
