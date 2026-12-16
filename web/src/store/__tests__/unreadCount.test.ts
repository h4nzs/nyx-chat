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

import { useConversationStore } from '../conversation'
import { asConversationId, asMessageId, asUserId } from '@nyx/shared'

const convId = asConversationId('conv98')

function makeMessage(id: string, senderId: string, createdAt: string) {
  return {
    id: asMessageId(id),
    conversationId: convId,
    senderId: asUserId(senderId),
    createdAt,
    content: `msg-${id}`,
    isSilent: false,
    reactions: []
  }
}

describe('updateConversationLastMessage anti re-count (issue #98)', () => {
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

  it('a new live message raises unread by exactly +1', () => {
    const t1 = new Date('2026-01-01T10:00:00Z').toISOString()
    useConversationStore
      .getState()
      .updateConversationLastMessage(convId, makeMessage('m1', 'peer', t1))
    const conv = useConversationStore.getState().conversations.find((c) => c.id === convId)!
    expect(conv.unreadCount).toBe(1)
  })

  it('double calls (socketListeners + doAddIncomingMessage) do NOT raise unread twice', () => {
    const t1 = new Date('2026-01-01T10:00:00Z').toISOString()
    const t2 = new Date('2026-01-01T10:00:01Z').toISOString()

    useConversationStore
      .getState()
      .updateConversationLastMessage(convId, makeMessage('dup1', 'peer', t1))
    useConversationStore
      .getState()
      .updateConversationLastMessage(convId, makeMessage('dup1', 'peer', t2))

    const conv = useConversationStore.getState().conversations.find((c) => c.id === convId)!
    expect(conv.unreadCount).toBe(1)
  })

  it('an old re-emitted message (createdAt older than lastMessage) does not raise unread twice', () => {
    const t1 = new Date('2026-01-01T10:00:00Z').toISOString()
    const t0 = new Date('2026-01-01T09:00:00Z').toISOString()

    useConversationStore
      .getState()
      .updateConversationLastMessage(convId, makeMessage('re1', 'peer', t1))
    useConversationStore
      .getState()
      .updateConversationLastMessage(convId, makeMessage('re1', 'peer', t0))
    const conv = useConversationStore.getState().conversations.find((c) => c.id === convId)!
    expect(conv.unreadCount).toBe(1)
  })

  it('re-delivery of an old message NOT yet counted is still counted once (correct unread)', () => {
    const t2 = new Date('2026-01-01T10:00:02Z').toISOString()
    const t0 = new Date('2026-01-01T09:00:00Z').toISOString()
    useConversationStore
      .getState()
      .updateConversationLastMessage(convId, makeMessage('later2', 'peer', t2))
    useConversationStore
      .getState()
      .updateConversationLastMessage(convId, makeMessage('older2', 'peer', t0))

    const conv = useConversationStore.getState().conversations.find((c) => c.id === convId)!
    expect(conv.unreadCount).toBe(2)
  })

  it('own messages never raise unread', () => {
    const t1 = new Date('2026-01-01T10:00:00Z').toISOString()
    useConversationStore
      .getState()
      .updateConversationLastMessage(convId, makeMessage('mine2', 'me', t1))
    const conv = useConversationStore.getState().conversations.find((c) => c.id === convId)!
    expect(conv.unreadCount).toBe(0)
  })
})
