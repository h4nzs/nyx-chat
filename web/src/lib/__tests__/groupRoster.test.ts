// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest'

let conversations: Array<Record<string, unknown>> = []
vi.mock('@store/conversation', () => ({
  useConversationStore: {
    getState: () => ({ conversations }),
    setState: vi.fn(),
    subscribe: vi.fn()
  }
}))
let myUserId = 'me-user'
vi.mock('@store/auth', () => ({
  useAuthStore: {
    getState: () => ({ user: { id: myUserId } }),
    setState: vi.fn(),
    subscribe: vi.fn()
  }
}))
vi.mock('@store/settings', () => ({
  useSettingsStore: {
    getState: () => ({ ephemeralReceiptsGroups: [] }),
    setState: vi.fn(),
    subscribe: vi.fn()
  }
}))
vi.mock('../sodiumInitializer', () => ({
  getSodium: vi.fn(async () => ({}))
}))

import { parseGroupMembers, roleAtLeast, GROUP_ROLE_RANK } from '@nyx/shared'
import { getGroupMembers, getMyGroupRole, amIGroupAdmin } from '../groupPseudonyms'

describe('parseGroupMembers (shared — validasi roster tak terpercaya)', () => {
  it('accepts a complete valid roster (userId, role, joinedAtGeneration)', () => {
    const roster = [
      { userId: 'u1', role: 'OWNER', joinedAtGeneration: 1 },
      { userId: 'u2', role: 'ADMIN', joinedAtGeneration: 2 },
      { userId: 'u3', role: 'MEMBER', joinedAtGeneration: 1 }
    ]
    expect(parseGroupMembers(roster)).toEqual(roster)
  })

  it('drops entries without userId / non-objects / non-array roster', () => {
    const out = parseGroupMembers([
      { role: 'ADMIN', joinedAtGeneration: 1 },
      null,
      'not-an-object',
      { userId: 'u-ok', role: 'MEMBER', joinedAtGeneration: 3 }
    ])
    expect(out).toEqual([{ userId: 'u-ok', role: 'MEMBER', joinedAtGeneration: 3 }])
    expect(parseGroupMembers(undefined)).toEqual([])
    expect(parseGroupMembers('corrupt')).toEqual([])
    expect(parseGroupMembers(42)).toEqual([])
  })

  it('unknown role fails safe to MEMBER (members must not disappear)', () => {
    const out = parseGroupMembers([
      { userId: 'u1', role: 'SUPERGOD', joinedAtGeneration: 1 },
      { userId: 'u2', role: undefined, joinedAtGeneration: 1 },
      { userId: 'u3', role: 123, joinedAtGeneration: 1 }
    ])
    expect(out.map((m) => m.role)).toEqual(['MEMBER', 'MEMBER', 'MEMBER'])
    expect(out[0]?.userId).toBe('u1')
    expect(out[2]?.joinedAtGeneration).toBe(1)
  })

  it('missing/non-number joinedAtGeneration → 0', () => {
    const out = parseGroupMembers([
      { userId: 'u1', role: 'MEMBER' },
      { userId: 'u2', role: 'MEMBER', joinedAtGeneration: 'x' }
    ])
    expect(out.map((m) => m.joinedAtGeneration)).toEqual([0, 0])
  })
})

describe('roleAtLeast (shared — hierarki OWNER > ADMIN > MEMBER)', () => {
  it('rank berurutan: OWNER(3) > ADMIN(2) > MEMBER(1)', () => {
    expect(GROUP_ROLE_RANK.OWNER).toBeGreaterThan(GROUP_ROLE_RANK.ADMIN)
    expect(GROUP_ROLE_RANK.ADMIN).toBeGreaterThan(GROUP_ROLE_RANK.MEMBER)
  })

  it('ADMIN meets the minimum for ADMIN & MEMBER, but not OWNER', () => {
    expect(roleAtLeast('ADMIN', 'ADMIN')).toBe(true)
    expect(roleAtLeast('ADMIN', 'MEMBER')).toBe(true)
    expect(roleAtLeast('ADMIN', 'OWNER')).toBe(false)
  })

  it('OWNER meets all minimums; MEMBER only MEMBER', () => {
    expect(roleAtLeast('OWNER', 'OWNER')).toBe(true)
    expect(roleAtLeast('OWNER', 'ADMIN')).toBe(true)
    expect(roleAtLeast('OWNER', 'MEMBER')).toBe(true)
    expect(roleAtLeast('MEMBER', 'MEMBER')).toBe(true)
    expect(roleAtLeast('MEMBER', 'ADMIN')).toBe(false)
    expect(roleAtLeast('MEMBER', 'OWNER')).toBe(false)
  })
})

describe('getGroupMembers / getMyGroupRole (web — read v3 metadata)', () => {
  beforeEach(async () => {
    myUserId = 'me-user'
    conversations = []
  })

  it('metadata v3 → roster parsed; v2/v1 → undefined (not v3)', () => {
    conversations = [
      {
        id: 'conv-v3',
        isGroup: true,
        decryptedMetadata: {
          v: 3,
          generation: 2,
          members: [
            { userId: 'me-user', role: 'OWNER', joinedAtGeneration: 1 },
            { userId: 'peer-1', role: 'MEMBER', joinedAtGeneration: 1 }
          ]
        }
      },
      {
        id: 'conv-v2',
        isGroup: true,
        decryptedMetadata: { v: 2, generation: 1, pseudonymMap: { A: 'me-user' } }
      },
      { id: 'conv-v1', isGroup: true, decryptedMetadata: { title: 'legacy' } }
    ]
    expect(getGroupMembers('conv-v3')).toEqual([
      { userId: 'me-user', role: 'OWNER', joinedAtGeneration: 1 },
      { userId: 'peer-1', role: 'MEMBER', joinedAtGeneration: 1 }
    ])
    expect(getGroupMembers('conv-v2')).toBeUndefined()
    expect(getGroupMembers('conv-v1')).toBeUndefined()
    expect(getGroupMembers('missing')).toBeUndefined()
  })

  it('getMyGroupRole finds my role from the roster', () => {
    conversations = [
      {
        id: 'conv1',
        isGroup: true,
        decryptedMetadata: {
          v: 3,
          generation: 1,
          members: [
            { userId: 'me-user', role: 'OWNER', joinedAtGeneration: 1 },
            { userId: 'peer-1', role: 'MEMBER', joinedAtGeneration: 1 }
          ]
        }
      }
    ]
    expect(getMyGroupRole('conv1')).toBe('OWNER')
    expect(getMyGroupRole('missing')).toBeUndefined()
  })

  it('getMyGroupRole: not a roster member → undefined', () => {
    myUserId = 'outsider'
    conversations = [
      {
        id: 'conv1',
        isGroup: true,
        decryptedMetadata: {
          v: 3,
          generation: 1,
          members: [{ userId: 'peer-1', role: 'OWNER', joinedAtGeneration: 1 }]
        }
      }
    ]
    expect(getMyGroupRole('conv1')).toBeUndefined()
  })
})

describe('amIGroupAdmin (web — admin check from v3 roster, fail-closed)', () => {
  beforeEach(async () => {
    myUserId = 'me-user'
    conversations = []
  })

  it('v3: OWNER and ADMIN = admin; MEMBER is not', () => {
    conversations = [
      {
        id: 'owner-conv',
        isGroup: true,
        decryptedMetadata: {
          v: 3,
          generation: 1,
          members: [{ userId: 'me-user', role: 'OWNER', joinedAtGeneration: 1 }]
        }
      },
      {
        id: 'admin-conv',
        isGroup: true,
        decryptedMetadata: {
          v: 3,
          generation: 1,
          members: [{ userId: 'me-user', role: 'ADMIN', joinedAtGeneration: 2 }]
        }
      },
      {
        id: 'member-conv',
        isGroup: true,
        decryptedMetadata: {
          v: 3,
          generation: 1,
          members: [{ userId: 'me-user', role: 'MEMBER', joinedAtGeneration: 2 }]
        }
      }
    ]
    expect(amIGroupAdmin('owner-conv')).toBe(true)
    expect(amIGroupAdmin('admin-conv')).toBe(true)
    expect(amIGroupAdmin('member-conv')).toBe(false)
  })

  it('without a v3 roster (v1/v2): ADMIN/OWNER roles in participants NO LONGER grant admin', () => {
    conversations = [
      {
        id: 'legacy-admin',
        isGroup: true,
        decryptedMetadata: { v: 2, generation: 1, pseudonymMap: {} },
        participants: [{ id: 'me-user', role: 'ADMIN' }]
      },
      {
        id: 'legacy-owner',
        isGroup: true,
        decryptedMetadata: { title: 'v1' },
        participants: [{ id: 'me-user', role: 'OWNER' }]
      }
    ]
    expect(amIGroupAdmin('legacy-admin')).toBe(false)
    expect(amIGroupAdmin('legacy-owner')).toBe(false)
  })
})
