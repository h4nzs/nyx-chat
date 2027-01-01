// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  authFetch: vi.fn(),
  toastError: vi.fn(),
  clearMessagesForConversation: vi.fn(),
  deleteConversation: vi.fn().mockResolvedValue(undefined),
  forgetConversation: vi.fn().mockResolvedValue(undefined),
  getMyAdminToken: vi.fn()
}))

vi.mock('@utils/crypto', () => ({
  encryptMessage: vi.fn(),
  encryptGroupMetadata: vi.fn(),
  decryptGroupMetadata: vi.fn(),
  forceRotateGroupSenderKey: vi.fn(),
  ensureGroupSession: vi.fn(),
  checkAndRefillOneTimePreKeys: vi.fn(),
  generatePseudonymMap: vi.fn(),
  getPseudonymMap: vi.fn()
}))
vi.mock('@lib/api', () => ({ api: vi.fn(), authFetch: mocks.authFetch }))
vi.mock('@lib/transportClient', () => ({
  transportClient: { connected: false, sendEvent: vi.fn(), on: vi.fn() },
  emitSessionKeyRequest: vi.fn(),
  emitGroupKeyDistribution: vi.fn(),
  emitMetadataUpdated: vi.fn(),
  fireGhostSync: vi.fn(),
  disconnectSocket: vi.fn(),
  connectSocket: vi.fn()
}))
vi.mock('@store/message', () => ({
  useMessageStore: {
    getState: () => ({ clearMessagesForConversation: mocks.clearMessagesForConversation })
  }
}))
vi.mock('@lib/shadowVaultDb', () => ({
  shadowVault: {
    deleteConversation: mocks.deleteConversation,
    forgetConversation: mocks.forgetConversation,
    deleteConversationMessages: vi.fn()
  }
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
  default: { error: mocks.toastError, success: vi.fn(), loading: vi.fn() }
}))
vi.mock('@utils/feedback', () => ({ captureAndLog: vi.fn() }))
vi.mock('@lib/groupPseudonyms', () => ({
  generateDeliveryTokenMap: vi.fn().mockResolvedValue({}),
  findPseudonymInMap: vi.fn(),
  getMyAdminToken: mocks.getMyAdminToken
}))
vi.mock('../../i18n', () => ({ default: { t: (k: string) => k } }))

import { useConversationStore } from '../conversation'
import { asConversationId } from '@nyx/shared'

function soloGroup() {
  return {
    id: asConversationId('group-1'),
    isGroup: true,
    participants: [],
    decryptedMetadata: {
      v: 3,
      authSecret: 'GROUP_TOKEN',
      participants: ['me'],
      members: [{ userId: 'me', role: 'OWNER', joinedAtGeneration: 1 }]
    }
  }
}

describe('deleteGroup', () => {
  beforeEach(() => {
    mocks.authFetch.mockReset().mockResolvedValue({})
    mocks.toastError.mockClear()
    mocks.getMyAdminToken.mockReset().mockReturnValue('ADMIN_TOKEN')
    useConversationStore.setState({
      conversations: [soloGroup()],
      activeId: null
    } as never)
  })

  it('leaves then purges the solo group with both credentials', async () => {
    await useConversationStore.getState().deleteGroup('group-1')

    expect(mocks.authFetch).toHaveBeenCalledTimes(2)
    expect(mocks.authFetch.mock.calls[0]?.[0]).toBe('/api/conversations/group-1/leave')
    expect(mocks.authFetch.mock.calls[0]?.[1]).toMatchObject({
      method: 'DELETE',
      headers: { 'X-Group-Token': 'GROUP_TOKEN' }
    })
    expect(mocks.authFetch.mock.calls[1]?.[0]).toBe('/api/conversations/group-1/group')
    expect(mocks.authFetch.mock.calls[1]?.[1]).toMatchObject({
      method: 'DELETE',
      headers: { 'X-Group-Token': 'GROUP_TOKEN', 'X-Admin-Token': 'ADMIN_TOKEN' }
    })
    expect(useConversationStore.getState().conversations).toHaveLength(0)
  })

  it('refuses before any request while another member remains', async () => {
    useConversationStore.setState({
      conversations: [
        {
          ...soloGroup(),
          participants: [{ id: 'peer', name: '', role: 'MEMBER' }],
          decryptedMetadata: {
            ...soloGroup().decryptedMetadata,
            participants: ['me', 'peer'],
            members: [
              { userId: 'me', role: 'OWNER', joinedAtGeneration: 1 },
              { userId: 'peer', role: 'MEMBER', joinedAtGeneration: 1 }
            ]
          }
        }
      ],
      activeId: null
    } as never)

    await useConversationStore.getState().deleteGroup('group-1')

    expect(mocks.authFetch).not.toHaveBeenCalled()
    expect(mocks.toastError).toHaveBeenCalled()
    expect(useConversationStore.getState().conversations).toHaveLength(1)
  })
})
