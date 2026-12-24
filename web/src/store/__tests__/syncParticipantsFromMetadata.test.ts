// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@utils/crypto', () => ({
  encryptMessage: vi.fn().mockResolvedValue({ ciphertext: 'ct', mk: undefined }),
  encryptGroupMetadata: vi.fn().mockResolvedValue('meta'),
  decryptGroupMetadata: vi.fn().mockResolvedValue(null),
  forceRotateGroupSenderKey: vi.fn().mockResolvedValue(undefined),
  getPseudonymMap: vi.fn().mockReturnValue(undefined),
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
vi.mock('@store/message', () => ({
  useMessageStore: {
    getState: () => ({
      reDecryptPendingMessages: vi.fn(),
      loadMessagesForConversation: vi.fn()
    })
  }
}))
vi.mock('@lib/keychainDb', () => ({ saveCachedGroupParticipants: vi.fn() }))
vi.mock('@lib/groupProfileKeys', () => ({ applyGroupProfileKeys: vi.fn() }))
vi.mock('@lib/shadowVaultDb', () => ({ shadowVault: { saveConversation: vi.fn() } }))

import { useConversationStore } from '../conversation'
import { decryptGroupMetadata, forceRotateGroupSenderKey, getPseudonymMap } from '@utils/crypto'
import { asConversationId, asUserId } from '@nyx/shared'
import type { GroupMemberEntry } from '@nyx/shared'

const convId = asConversationId('conv-roster')

beforeEach(() => {
  vi.mocked(getPseudonymMap).mockReset()
  vi.mocked(getPseudonymMap).mockReturnValue(undefined)
})

function findConv() {
  return useConversationStore.getState().conversations.find((c) => c.id === convId)!
}

describe('syncParticipantsFromMetadata (T4 roster v3 mirror)', () => {
  beforeEach(() => {
    useConversationStore.setState({
      conversations: [
        {
          id: convId,
          isGroup: true,
          participants: [{ id: asUserId('me'), role: 'MEMBER' }]
        },
        {
          id: asConversationId('conv-lain'),
          isGroup: true,
          participants: [{ id: asUserId('other-person'), role: 'MEMBER' }]
        }
      ],
      activeId: null
    } as never)
  })

  it('full roster mirror: OWNER/ADMIN/MEMBER roles wired to participants', () => {
    const members: GroupMemberEntry[] = [
      { userId: 'me', role: 'OWNER', joinedAtGeneration: 1 },
      { userId: 'admin-1', role: 'ADMIN', joinedAtGeneration: 1 },
      { userId: 'member-1', role: 'MEMBER', joinedAtGeneration: 1 }
    ]
    useConversationStore.getState().syncParticipantsFromMetadata(convId, members)

    const participants = findConv().participants
    expect(participants.map((p) => ({ id: p.id, role: p.role }))).toEqual([
      { id: asUserId('me'), role: 'OWNER' },
      { id: asUserId('admin-1'), role: 'ADMIN' },
      { id: asUserId('member-1'), role: 'MEMBER' }
    ])
  })

  it('re-sync KEEPS the profile cache of old members (name/avatar/encryptedProfile)', () => {
    useConversationStore.setState({
      conversations: [
        {
          id: convId,
          isGroup: true,
          participants: [
            {
              id: asUserId('peer-old'),
              name: 'Budi',
              username: 'budi',
              avatarUrl: 'https://cdn/ava.png',
              encryptedProfile: 'enc-profile',
              role: 'MEMBER'
            }
          ]
        }
      ],
      activeId: null
    } as never)

    useConversationStore
      .getState()
      .syncParticipantsFromMetadata(convId, [
        { userId: 'peer-old', role: 'ADMIN', joinedAtGeneration: 2 }
      ])

    const p = findConv().participants[0]!
    expect(p.role).toBe('ADMIN')
    expect(p.name).toBe('Budi')
    expect(p.username).toBe('budi')
    expect(p.avatarUrl).toBe('https://cdn/ava.png')
    expect(p.encryptedProfile).toBe('enc-profile')
  })

  it('re-sync keeps keys for legacy pseudonym participant ids', () => {
    useConversationStore.setState({
      conversations: [
        {
          id: convId,
          isGroup: true,
          participants: [
            {
              id: asUserId('pseudo-peer'),
              name: 'Budi',
              role: 'MEMBER',
              pqPublicKey: 'peer-pq-key',
              devices: [{ id: 'dev-peer', pqPublicKey: 'peer-pq-key' }]
            }
          ]
        }
      ],
      activeId: null
    } as never)
    vi.mocked(getPseudonymMap).mockReturnValueOnce({ 'pseudo-peer': 'peer-old' })

    useConversationStore
      .getState()
      .syncParticipantsFromMetadata(convId, [
        { userId: 'peer-old', role: 'ADMIN', joinedAtGeneration: 2 }
      ])

    const member = findConv().participants[0]!
    expect(member.id).toBe(asUserId('pseudo-peer'))
    expect(member.role).toBe('ADMIN')
    expect(member.pqPublicKey).toBe('peer-pq-key')
    expect(member.devices).toEqual([{ id: 'dev-peer', pqPublicKey: 'peer-pq-key' }])
  })

  it('members who leave the metadata roster disappear from the mirror', () => {
    useConversationStore.setState({
      conversations: [
        {
          id: convId,
          isGroup: true,
          participants: [
            { id: asUserId('me'), role: 'OWNER' },
            { id: asUserId('kick-me'), role: 'MEMBER' }
          ]
        }
      ],
      activeId: null
    } as never)

    useConversationStore
      .getState()
      .syncParticipantsFromMetadata(convId, [
        { userId: 'me', role: 'OWNER', joinedAtGeneration: 1 }
      ])

    expect(findConv().participants.map((p) => p.id)).toEqual([asUserId('me')])
  })

  it('metadata refresh keeps existing participant PQ keys and devices', async () => {
    useConversationStore.setState({
      conversations: [
        {
          id: convId,
          isGroup: true,
          encryptedMetadata: 'old-meta',
          participants: [
            {
              id: asUserId('me'),
              name: 'Me',
              role: 'OWNER',
              pqPublicKey: 'me-pq-key',
              devices: [{ id: 'dev-me', pqPublicKey: 'me-pq-key' }]
            },
            {
              id: asUserId('peer-old'),
              name: 'Budi',
              role: 'ADMIN',
              pqPublicKey: 'peer-pq-key',
              devices: [{ id: 'dev-peer', pqPublicKey: 'peer-pq-key' }]
            }
          ]
        }
      ],
      activeId: null
    } as never)
    vi.mocked(decryptGroupMetadata).mockResolvedValueOnce({
      v: 3,
      generation: 4,
      participants: ['me', 'peer-old', 'new-peer']
    } as never)

    await useConversationStore
      .getState()
      .updateConversation(convId, { encryptedMetadata: 'new-meta' })

    const participants = findConv().participants
    const me = participants.find((p) => p.id === asUserId('me'))!
    const peer = participants.find((p) => p.id === asUserId('peer-old'))!
    const fresh = participants.find((p) => p.id === asUserId('new-peer'))!
    expect(me.pqPublicKey).toBe('me-pq-key')
    expect(me.devices).toEqual([{ id: 'dev-me', pqPublicKey: 'me-pq-key' }])
    expect(peer.pqPublicKey).toBe('peer-pq-key')
    expect(peer.devices).toEqual([{ id: 'dev-peer', pqPublicKey: 'peer-pq-key' }])
    expect(peer.name).toBe('Budi')
    expect(fresh).toMatchObject({ id: asUserId('new-peer'), role: 'MEMBER' })
  })

  it('metadata refresh keeps keys for legacy pseudonym participant ids', async () => {
    useConversationStore.setState({
      conversations: [
        {
          id: convId,
          isGroup: true,
          encryptedMetadata: 'old-meta',
          participants: [
            {
              id: asUserId('pseudo-peer'),
              name: 'Budi',
              role: 'MEMBER',
              pqPublicKey: 'peer-pq-key',
              devices: [{ id: 'dev-peer', pqPublicKey: 'peer-pq-key' }]
            }
          ]
        }
      ],
      activeId: null
    } as never)
    vi.mocked(getPseudonymMap).mockReturnValueOnce({ 'pseudo-peer': 'peer-old' })
    vi.mocked(decryptGroupMetadata).mockResolvedValueOnce({
      v: 2,
      generation: 3,
      participants: ['peer-old']
    } as never)

    await useConversationStore
      .getState()
      .updateConversation(convId, { encryptedMetadata: 'new-meta' })

    const member = findConv().participants[0]!
    expect(member.id).toBe(asUserId('pseudo-peer'))
    expect(member.pqPublicKey).toBe('peer-pq-key')
    expect(member.devices).toEqual([{ id: 'dev-peer', pqPublicKey: 'peer-pq-key' }])
  })

  it('other conversations are untouched', () => {
    const lainId = asConversationId('conv-lain')
    useConversationStore
      .getState()
      .syncParticipantsFromMetadata(convId, [
        { userId: 'me', role: 'OWNER', joinedAtGeneration: 1 }
      ])
    const lain = useConversationStore.getState().conversations.find((c) => c.id === lainId)!
    expect(lain.participants).toEqual([{ id: asUserId('other-person'), role: 'MEMBER' }])
  })

  it('corrupt roster (entry without userId, odd role) is still safe — fail-safe MEMBER', () => {
    useConversationStore.getState().syncParticipantsFromMetadata(convId, [
      { userId: 'u1', role: 'HACKER', joinedAtGeneration: 1 },
      { role: 'ADMIN', joinedAtGeneration: 1 }
    ] as never as GroupMemberEntry[])

    const participants = findConv().participants
    expect(participants).toHaveLength(1)
    expect(participants[0]).toMatchObject({ id: asUserId('u1'), role: 'MEMBER' })
  })
})

describe('removeParticipant + addParticipants sync metadata.members (T4 race fix)', () => {
  beforeEach(() => {
    useConversationStore.setState({
      conversations: [
        {
          id: convId,
          isGroup: true,
          requiresKeyRotation: false,
          participants: [
            { id: asUserId('me'), role: 'OWNER' },
            { id: asUserId('peer-1'), role: 'MEMBER' }
          ],
          decryptedMetadata: {
            v: 3,
            generation: 2,
            participants: ['me', 'peer-1'],
            pseudonymMap: { P1: 'me', P2: 'peer-1' },
            members: [
              { userId: 'me', role: 'OWNER', joinedAtGeneration: 1 },
              { userId: 'peer-1', role: 'MEMBER', joinedAtGeneration: 1 }
            ]
          }
        }
      ],
      activeId: null
    } as never)
  })

  it('kick: removeParticipant ALSO removes from metadata.members/participants', () => {
    useConversationStore.getState().removeParticipant(convId, 'peer-1')

    const conv = findConv()
    expect(conv.participants.map((p) => p.id)).toEqual([asUserId('me')])
    const meta = conv.decryptedMetadata as { members: GroupMemberEntry[]; participants: string[] }
    expect(meta.members.map((m) => m.userId)).toEqual(['me'])
    expect(meta.participants).toEqual(['me'])
    expect(conv.requiresKeyRotation).toBe(true)
  })

  it('add: addParticipants puts new members into metadata.members (MEMBER)', () => {
    useConversationStore
      .getState()
      .addParticipants(convId, [{ id: asUserId('newbie'), name: '', role: 'MEMBER' }])

    const conv = findConv()
    expect(conv.participants.map((p) => p.id)).toContain(asUserId('newbie'))
    const meta = conv.decryptedMetadata as {
      members: GroupMemberEntry[]
      participants: string[]
      deliveryTokenMap?: Record<string, string>
    }
    expect(meta.members.map((m) => m.userId)).toContain('newbie')
    const newbie = meta.members.find((m) => m.userId === 'newbie')!
    expect(newbie.role).toBe('MEMBER')
    expect(newbie.joinedAtGeneration).toBe(2)
    expect(meta.participants).toContain('newbie')
  })

  it('add: invite delivery token also enters the metadata deliveryTokenMap', () => {
    useConversationStore
      .getState()
      .addParticipants(convId, [{ id: asUserId('newbie'), name: '', role: 'MEMBER' }], {
        deliveryTokens: { newbie: 'tok-newbie' }
      })

    const meta = findConv().decryptedMetadata as { deliveryTokenMap?: Record<string, string> }
    expect(meta.deliveryTokenMap?.newbie).toBe('tok-newbie')
  })

  it('add: rotation keeps membership delivery tokens unchanged and stores handles separately', async () => {
    const {
      setGroupMailboxTokenOverride,
      getGroupMailboxTokenForUser,
      resetGroupMailboxOverridesForTests
    } = await import('@lib/groupPseudonyms')
    const originalTokens = { me: 'tok-me', 'peer-1': 'tok-peer-1' }
    useConversationStore.setState({
      conversations: [
        {
          id: convId,
          isGroup: true,
          participants: [
            { id: asUserId('me'), role: 'MEMBER' },
            { id: asUserId('peer-1'), role: 'MEMBER' }
          ],
          decryptedMetadata: {
            v: 3,
            generation: 2,
            participants: ['me', 'peer-1'],
            members: [
              { userId: 'me', role: 'OWNER', joinedAtGeneration: 1 },
              { userId: 'peer-1', role: 'MEMBER', joinedAtGeneration: 1 }
            ],
            deliveryTokenMap: { ...originalTokens }
          }
        }
      ],
      activeId: null
    } as never)
    await setGroupMailboxTokenOverride(convId, 'peer-1', 'tok-rotated')
    try {
      useConversationStore
        .getState()
        .addParticipants(convId, [{ id: asUserId('newbie'), name: '', role: 'MEMBER' }], {
          deliveryTokens: { newbie: 'tok-newbie' }
        })
      const meta = findConv().decryptedMetadata as {
        deliveryTokenMap?: Record<string, string>
      }
      expect(meta.deliveryTokenMap).toEqual({ ...originalTokens, newbie: 'tok-newbie' })
      expect(meta.deliveryTokenMap?.['peer-1']).toBe('tok-peer-1')
      expect(getGroupMailboxTokenForUser(convId, 'peer-1')).toBe('tok-rotated')
    } finally {
      resetGroupMailboxOverridesForTests()
    }
  })

  it('add: does NOT trigger forceRotateGroupSenderKey (rotation only via explicit rotateGroupKey)', () => {
    vi.mocked(forceRotateGroupSenderKey).mockClear()
    useConversationStore
      .getState()
      .addParticipants(convId, [{ id: asUserId('newbie'), name: '', role: 'MEMBER' }])
    expect(forceRotateGroupSenderKey).not.toHaveBeenCalled()
    expect(findConv().requiresKeyRotation).toBe(true)
  })

  it('kick → sync mirror: a kicked member does NOT come back (main regression)', () => {
    useConversationStore.getState().removeParticipant(convId, 'peer-1')
    const meta = findConv().decryptedMetadata as { members: GroupMemberEntry[] }
    useConversationStore.getState().syncParticipantsFromMetadata(convId, meta.members)
    expect(findConv().participants.map((p) => p.id)).toEqual([asUserId('me')])
  })
})
