// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest'

const { saveConversationMock, decryptAndCacheMock, upsertContactMock, pseudonymMaps } = vi.hoisted(
  () => ({
    saveConversationMock: vi.fn().mockResolvedValue(undefined),
    decryptAndCacheMock: vi.fn().mockResolvedValue({ name: 'Peer New' }),
    upsertContactMock: vi.fn().mockResolvedValue(undefined),
    pseudonymMaps: new Map<string, Record<string, string>>()
  })
)

vi.mock('@utils/crypto', () => ({
  encryptMessage: vi.fn().mockResolvedValue({ ciphertext: 'ct', mk: undefined }),
  encryptGroupMetadata: vi.fn().mockResolvedValue('meta'),
  decryptGroupMetadata: vi.fn().mockResolvedValue(null),
  forceRotateGroupSenderKey: vi.fn().mockResolvedValue(undefined),
  ensureGroupSession: vi.fn().mockResolvedValue(undefined),
  checkAndRefillOneTimePreKeys: vi.fn(),
  generatePseudonymMap: vi.fn().mockResolvedValue({}),
  getPseudonymMap: (conversationId: string) => pseudonymMaps.get(conversationId)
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
vi.mock('@store/profile', () => ({
  useProfileStore: { getState: () => ({ decryptAndCache: decryptAndCacheMock }) }
}))
vi.mock('@lib/contactStore', () => ({ upsertContact: upsertContactMock }))
vi.mock('@lib/shadowVaultDb', () => ({ shadowVault: { saveConversation: saveConversationMock } }))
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
import { asConversationId, asUserId } from '@nyx/shared'

const directId = asConversationId('conv-direct')
const groupId = asConversationId('conv-group')

async function flushAsync(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function findConv(id: string) {
  return useConversationStore.getState().conversations.find((c) => c.id === id)!
}

describe('updateParticipantDetails — peer profile reaches the chat list/story tray', () => {
  beforeEach(() => {
    saveConversationMock.mockClear()
    decryptAndCacheMock.mockClear()
    upsertContactMock.mockClear()
    pseudonymMaps.clear()

    useConversationStore.setState({
      conversations: [
        {
          id: directId,
          isGroup: false,
          participants: [
            { id: asUserId('me'), role: 'MEMBER' },
            { id: asUserId('peer'), role: 'MEMBER', encryptedProfile: 'OLD-DIRECT' }
          ]
        },
        {
          id: groupId,
          isGroup: true,
          participants: [
            { id: asUserId('pseudo-peer'), role: 'MEMBER', encryptedProfile: 'OLD-GROUP' }
          ]
        }
      ],
      activeId: null
    } as never)
  })

  it("1:1: the participant's encryptedProfile is replaced, decrypted, and the contact refreshed", async () => {
    useConversationStore
      .getState()
      .updateParticipantDetails({ id: asUserId('peer'), encryptedProfile: 'NEW-DIRECT' })
    await flushAsync()

    const peer = findConv(directId).participants.find((p) => String(p.id) === 'peer')!
    expect(peer.encryptedProfile).toBe('NEW-DIRECT')

    expect(decryptAndCacheMock).toHaveBeenCalledWith('peer', 'NEW-DIRECT')
    expect(upsertContactMock).toHaveBeenCalledWith({
      userId: 'peer',
      encryptedProfile: 'NEW-DIRECT'
    })
    expect(saveConversationMock).toHaveBeenCalled()
    const persisted = saveConversationMock.mock.calls[0]![0] as {
      id: string
      participants: Array<{ id: string; encryptedProfile?: string }>
    }
    expect(persisted.id).toBe(directId)
    expect(persisted.participants.find((p) => p.id === 'peer')!.encryptedProfile).toBe('NEW-DIRECT')

    expect(findConv(groupId).participants[0]!.encryptedProfile).toBe('OLD-GROUP')
  })

  it('group v2: participant pseudonym is updated without overwriting the pseudonym id', async () => {
    pseudonymMaps.set(groupId, { 'pseudo-peer': 'peer' })

    useConversationStore
      .getState()
      .updateParticipantDetails({ id: asUserId('peer'), encryptedProfile: 'NEW-GROUP' })
    await flushAsync()

    const member = findConv(groupId).participants[0]!
    expect(member.id).toBe('pseudo-peer')
    expect(member.encryptedProfile).toBe('NEW-GROUP')
    expect(decryptAndCacheMock).toHaveBeenCalledWith('peer', 'NEW-GROUP')
  })

  it('user outside any conversation → no change / persist', async () => {
    useConversationStore
      .getState()
      .updateParticipantDetails({ id: asUserId('stranger'), encryptedProfile: 'NEW-X' })
    await flushAsync()

    expect(findConv(directId).participants[1]!.encryptedProfile).toBe('OLD-DIRECT')
    expect(saveConversationMock).not.toHaveBeenCalled()
    expect(decryptAndCacheMock).not.toHaveBeenCalled()
  })
})
