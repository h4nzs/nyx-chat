// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest'

let conversations: Array<Record<string, unknown>> = []
let currentUser: { id: string } | null = { id: 'u-owner' }

vi.mock('@store/conversation', () => ({
  useConversationStore: {
    getState: () => ({ conversations }),
    setState: vi.fn(),
    subscribe: vi.fn()
  }
}))
vi.mock('@store/auth', () => ({
  useAuthStore: {
    getState: () => ({ user: currentUser }),
    setState: vi.fn(),
    subscribe: vi.fn()
  }
}))
vi.mock('../groupPseudonyms', () => ({
  getGroupMembers: (conversationId: string) =>
    (
      conversations.find((c) => c.id === conversationId)?.decryptedMetadata as
        | {
            members?: unknown
          }
        | undefined
    )?.members,
  getMyAdminToken: () => undefined,
  isGroupAdminUserId: (conversationId: string, userId: string) => {
    const meta = conversations.find((c) => c.id === conversationId)?.decryptedMetadata as
      | { members?: Array<{ userId: string; role: string }> }
      | undefined
    const role = meta?.members?.find((m) => m.userId === userId)?.role
    return role === 'OWNER' || role === 'ADMIN'
  },
  resolvePseudonymToUserId: (conversationId: string, pseudonym: string) => {
    const meta = conversations.find((c) => c.id === conversationId)?.decryptedMetadata as
      | { pseudonymMap?: Record<string, string> }
      | undefined
    return meta?.pseudonymMap?.[pseudonym]
  }
}))

import { parseGroupPermissions } from '@nyx/shared'
import {
  canSenderAddMembers,
  canSenderEditGroupInfo,
  canSenderSendMessages,
  canUserAddMembers,
  canUserEditGroupInfo,
  canUserSendMessages,
  getGroupPermissions,
  isAuthorizedGroupMetadataUpdate
} from '../groupPermissions'

const members = [
  { userId: 'u-owner', role: 'OWNER', joinedAtGeneration: 1 },
  { userId: 'u-admin', role: 'ADMIN', joinedAtGeneration: 1 },
  { userId: 'u-member', role: 'MEMBER', joinedAtGeneration: 1 }
]

function baseMeta(permissions: Record<string, string> = {}) {
  return {
    v: 3,
    generation: 1,
    title: 'Group',
    description: 'Old',
    participants: ['u-owner', 'u-admin', 'u-member'],
    members,
    permissions: {
      sendMessages: 'everyone',
      editGroupInfo: 'everyone',
      addMembers: 'everyone',
      ...permissions
    },
    pseudonymMap: { P_OWNER: 'u-owner', P_ADMIN: 'u-admin', P_MEMBER: 'u-member' }
  }
}

describe('groupPermissions', () => {
  beforeEach(() => {
    currentUser = { id: 'u-owner' }
    conversations = [{ id: 'g1', isGroup: true, decryptedMetadata: baseMeta() }]
  })

  it('defaults missing permissions to everyone and fails closed for missing conversations', () => {
    conversations = [{ id: 'g1', isGroup: true, decryptedMetadata: baseMeta() }]
    expect(getGroupPermissions('g1')).toEqual({
      sendMessages: 'everyone',
      editGroupInfo: 'everyone',
      addMembers: 'everyone'
    })
    expect(canUserSendMessages('missing', 'u-member')).toBe(false)
    expect(parseGroupPermissions({ sendMessages: 'broken', editGroupInfo: 'ADMINS' })).toEqual({
      sendMessages: 'admins',
      editGroupInfo: 'admins',
      addMembers: 'everyone'
    })
  })

  it('enforces admins-only permissions for members and resolves pseudonyms for senders', () => {
    conversations = [
      {
        id: 'g1',
        isGroup: true,
        decryptedMetadata: baseMeta({
          sendMessages: 'admins',
          editGroupInfo: 'admins',
          addMembers: 'admins'
        })
      }
    ]
    expect(canUserSendMessages('g1', 'u-admin')).toBe(true)
    expect(canUserSendMessages('g1', 'u-member')).toBe(false)
    expect(canSenderSendMessages('g1', 'P_MEMBER')).toBe(false)
    expect(canSenderSendMessages('g1', 'P_ADMIN')).toBe(true)
    expect(canUserEditGroupInfo('g1', 'u-member')).toBe(false)
    expect(canSenderEditGroupInfo('g1', 'P_ADMIN')).toBe(true)
    expect(canUserAddMembers('g1', 'u-member')).toBe(false)
    expect(canSenderAddMembers('g1', 'P_MEMBER')).toBe(false)
  })

  it('allows everyone permissions for non-admin members', () => {
    expect(canUserEditGroupInfo('g1', 'u-member')).toBe(true)
    expect(canUserAddMembers('g1', 'u-member')).toBe(true)
  })

  it('allows non-admins to edit info or add members only when the old permission allows it', () => {
    const oldMeta = baseMeta()
    const titleChanged = { ...oldMeta, title: 'New title' }
    expect(isAuthorizedGroupMetadataUpdate(oldMeta, titleChanged, 'u-member')).toBe(true)

    const titleLocked = baseMeta({ editGroupInfo: 'admins' })
    expect(
      isAuthorizedGroupMetadataUpdate(titleLocked, { ...titleLocked, title: 'X' }, 'u-member')
    ).toBe(false)

    const addEveryone = {
      ...oldMeta,
      participants: [...oldMeta.participants, 'u-new'],
      members: [...members, { userId: 'u-new', role: 'MEMBER', joinedAtGeneration: 1 }]
    }
    expect(isAuthorizedGroupMetadataUpdate(oldMeta, addEveryone, 'u-member')).toBe(true)
    const addLocked = baseMeta({ addMembers: 'admins' })
    expect(
      isAuthorizedGroupMetadataUpdate(
        addLocked,
        {
          ...addLocked,
          participants: [...addLocked.participants, 'u-new'],
          members: [...members, { userId: 'u-new', role: 'MEMBER', joinedAtGeneration: 1 }]
        },
        'u-member'
      )
    ).toBe(false)
  })

  it('requires admin for role, permissions, and member removals', () => {
    const oldMeta = baseMeta()
    const promoted = {
      ...oldMeta,
      members: members.map((m) => (m.userId === 'u-member' ? { ...m, role: 'ADMIN' } : m))
    }
    expect(isAuthorizedGroupMetadataUpdate(oldMeta, promoted, 'u-member')).toBe(false)
    expect(isAuthorizedGroupMetadataUpdate(oldMeta, promoted, 'u-admin')).toBe(true)

    const locked = baseMeta({ sendMessages: 'admins' })
    expect(isAuthorizedGroupMetadataUpdate(oldMeta, locked, 'u-member')).toBe(false)
    expect(isAuthorizedGroupMetadataUpdate(oldMeta, locked, 'u-admin')).toBe(true)

    const removed = {
      ...oldMeta,
      participants: ['u-owner', 'u-admin'],
      members: members.filter((m) => m.userId !== 'u-member')
    }
    expect(isAuthorizedGroupMetadataUpdate(oldMeta, removed, 'u-member')).toBe(false)
    expect(isAuthorizedGroupMetadataUpdate(oldMeta, removed, 'u-admin')).toBe(true)
  })

  it('blocks downgrade, secret/map tampering, and admin-role additions by members', () => {
    const oldMeta = baseMeta()
    expect(isAuthorizedGroupMetadataUpdate(oldMeta, { ...oldMeta, v: 2 }, 'u-owner')).toBe(false)
    expect(
      isAuthorizedGroupMetadataUpdate(
        oldMeta,
        { ...oldMeta, title: 'X', authSecret: 'other' },
        'u-member'
      )
    ).toBe(false)
    expect(
      isAuthorizedGroupMetadataUpdate(
        oldMeta,
        { ...oldMeta, title: 'X', pseudonymMap: {} },
        'u-member'
      )
    ).toBe(false)

    const addedAdmin = {
      ...oldMeta,
      participants: [...oldMeta.participants, 'u-new'],
      members: [...members, { userId: 'u-new', role: 'ADMIN', joinedAtGeneration: 1 }]
    }
    expect(isAuthorizedGroupMetadataUpdate(oldMeta, addedAdmin, 'u-member')).toBe(false)

    const addedMemberPayload = {
      ...oldMeta,
      participants: [...oldMeta.participants, 'u-new'],
      members: [...members, { userId: 'u-new', role: 'MEMBER', joinedAtGeneration: 1 }],
      generation: 2,
      pseudonymMap: { ...oldMeta.pseudonymMap, P_NEW: 'u-new' }
    }
    expect(isAuthorizedGroupMetadataUpdate(oldMeta, addedMemberPayload, 'u-member')).toBe(true)
  })

  it('rejects a non-admin member-add that rewrites existing routing entries', () => {
    const oldMeta = baseMeta()
    const oldWithTokens = {
      ...oldMeta,
      deliveryTokenMap: {
        'u-owner': 'tok-owner',
        'u-admin': 'tok-admin',
        'u-member': 'tok-member'
      }
    }
    const addMember = {
      ...oldWithTokens,
      participants: [...oldMeta.participants, 'u-new'],
      members: [...members, { userId: 'u-new', role: 'MEMBER', joinedAtGeneration: 1 }],
      generation: 2
    }
    const remappedPseudonym = {
      ...addMember,
      pseudonymMap: { ...oldMeta.pseudonymMap, P_OWNER: 'u-new', P_NEW: 'u-new' }
    }
    expect(isAuthorizedGroupMetadataUpdate(oldWithTokens, remappedPseudonym, 'u-member')).toBe(
      false
    )

    const rewrittenTokens = {
      ...addMember,
      deliveryTokenMap: {
        ...oldWithTokens.deliveryTokenMap,
        'u-owner': 'tok-other',
        'u-new': 'tok-new'
      }
    }
    expect(isAuthorizedGroupMetadataUpdate(oldWithTokens, rewrittenTokens, 'u-member')).toBe(false)

    const validAdd = {
      ...addMember,
      pseudonymMap: { ...oldMeta.pseudonymMap, P_NEW: 'u-new' },
      deliveryTokenMap: { ...oldWithTokens.deliveryTokenMap, 'u-new': 'tok-new' }
    }
    expect(isAuthorizedGroupMetadataUpdate(oldWithTokens, validAdd, 'u-member')).toBe(true)
  })
})
