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
vi.mock('@store/auth', () => ({
  useAuthStore: {
    getState: () => ({ user: { id: 'me-user' } }),
    setState: vi.fn(),
    subscribe: vi.fn()
  }
}))
let ephemeralGroups: string[] = []
vi.mock('@store/settings', () => ({
  useSettingsStore: {
    getState: () => ({ ephemeralReceiptsGroups: ephemeralGroups }),
    setState: vi.fn(),
    subscribe: vi.fn()
  }
}))
vi.mock('../sodiumInitializer', () => ({
  getSodium: vi.fn(async () => ({
    randombytes_buf: (n: number) => {
      counter = (counter + 1) % 251
      return new Uint8Array(n).map((_, i) => (i * 31 + counter * 17 + 3) % 256)
    },
    to_base64: (b: Uint8Array, _v: number) => {
      let s = ''
      for (const byte of b) s += String.fromCharCode(33 + (byte % 90))
      return s
    },
    from_base64: (s: string) => new Uint8Array(s.length),
    memzero: vi.fn(),
    base64_variants: { URLSAFE_NO_PADDING: 0, ORIGINAL: 1, URLSAFE: 2 }
  }))
}))

let counter = 0

vi.mock('@utils/crypto', () => ({
  decryptGroupMetadata: vi.fn(async () => null)
}))

import {
  generateGroupPseudonym,
  generatePseudonymMap,
  getPseudonymMap,
  getMyPseudonym,
  ensureMyPseudonym,
  resolveSenderIdentityForGroup,
  requireGroupSenderIdentity,
  resolvePseudonymToUserId,
  isEphemeralReceipts,
  scheduleEphemeralReceipt,
  RECEIPT_JITTER_MAX_MS,
  getGroupMailboxTokenForUser,
  setGroupMailboxTokenOverride,
  resetGroupMailboxOverridesForTests,
  isGroupAdminUserId,
  canSenderChangeTimer
} from '../groupPseudonyms'
import { decryptGroupMetadata } from '@utils/crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const decryptGroupMetadataMock = vi.mocked(decryptGroupMetadata)

async function setConversations(convs: Array<Record<string, unknown>>) {
  conversations = convs
}

describe('T1 pseudonym helpers (lib/groupPseudonyms)', () => {
  beforeEach(async () => {
    counter = 0
    ephemeralGroups = []
    decryptGroupMetadataMock.mockReset()
    decryptGroupMetadataMock.mockResolvedValue(null)
    await setConversations([])
  })

  it('keeps rotated mailbox overrides separate from membership delivery tokens', async () => {
    resetGroupMailboxOverridesForTests()
    await setGroupMailboxTokenOverride('g1', 'u1', 'R'.repeat(43))
    await setConversations([
      {
        id: 'g1',
        isGroup: true,
        decryptedMetadata: { v: 3, deliveryTokenMap: { u1: 'D'.repeat(43) } }
      }
    ])
    expect(getGroupMailboxTokenForUser('g1', 'u1')).toBe('R'.repeat(43))
    await setGroupMailboxTokenOverride('g1', 'u1', null)
    expect(getGroupMailboxTokenForUser('g1', 'u1')).toBe('D'.repeat(43))
    resetGroupMailboxOverridesForTests()
  })

  it('generateGroupPseudonym produces a non-empty string from 16 random bytes', async () => {
    const p = await generateGroupPseudonym()
    expect(typeof p).toBe('string')
    expect(p.length).toBe(16)
  })

  it('generatePseudonymMap creates a unique entry per member with no collisions', async () => {
    const map = await generatePseudonymMap(['u1', 'u2', 'u3'])
    const pseudos = Object.keys(map)
    expect(pseudos).toHaveLength(3)
    expect(new Set(pseudos).size).toBe(3)
    expect(Object.values(map).sort()).toEqual(['u1', 'u2', 'u3'])
  })

  it('getPseudonymMap: v2 → map; v1/none → undefined', async () => {
    await setConversations([
      {
        id: 'conv-v2',
        isGroup: true,
        decryptedMetadata: { v: 2, generation: 1, pseudonymMap: { AAAA: 'u1' } }
      },
      { id: 'conv-v1', isGroup: true, decryptedMetadata: { title: 'legacy' } }
    ])
    expect(getPseudonymMap('conv-v2')).toEqual({ AAAA: 'u1' })
    expect(getPseudonymMap('conv-v1')).toBeUndefined()
    expect(getPseudonymMap('conv-missing')).toBeUndefined()
  })

  it('getMyPseudonym finds the pseudonym owned by the user', async () => {
    await setConversations([
      {
        id: 'conv1',
        isGroup: true,
        decryptedMetadata: {
          v: 2,
          generation: 1,
          pseudonymMap: { PSEUDO1: 'peer-1', PSEUDO2: 'me-user' }
        }
      }
    ])
    expect(await getMyPseudonym('conv1')).toBe('PSEUDO2')
    expect(await getMyPseudonym('conv-missing')).toBeUndefined()
  })

  it('ensureMyPseudonym: the store map is used directly (no decrypt)', async () => {
    await setConversations([
      {
        id: 'conv1',
        isGroup: true,
        decryptedMetadata: { v: 3, pseudonymMap: { AAAA: 'peer-1', BBBB: 'me-user' } }
      }
    ])
    expect(await ensureMyPseudonym('conv1')).toBe('BBBB')
    expect(decryptGroupMetadataMock).not.toHaveBeenCalled()
  })

  it('ensureMyPseudonym: hydrates from v2 metadata that has not been decrypted', async () => {
    decryptGroupMetadataMock.mockResolvedValueOnce({
      v: 2,
      pseudonymMap: { CCCC: 'me-user' }
    } as never)
    await setConversations([
      {
        id: 'conv2',
        isGroup: true,
        encryptedMetadata: JSON.stringify({
          v: 2,
          kind: 'group_metadata',
          chainId: 'c',
          ct: 'x',
          signature: 's'
        })
      }
    ])
    expect(await ensureMyPseudonym('conv2')).toBe('CCCC')
    expect(decryptGroupMetadataMock).toHaveBeenCalledTimes(1)
  })

  it('ensureMyPseudonym: non-v2 blob / no metadata → undefined (does not touch the chain)', async () => {
    await setConversations([
      {
        id: 'conv-v1',
        isGroup: true,
        encryptedMetadata: JSON.stringify({ header: { n: 0 }, ciphertext: 'ct' })
      },
      { id: 'conv-none', isGroup: true }
    ])
    expect(await ensureMyPseudonym('conv-v1')).toBeUndefined()
    expect(await ensureMyPseudonym('conv-none')).toBeUndefined()
    expect(decryptGroupMetadataMock).not.toHaveBeenCalled()
  })

  it('resolveSenderIdentityForGroup: always pseudonym; without a map (including v1) → undefined (no userId fallback)', async () => {
    await setConversations([
      {
        id: 'v2-ok',
        isGroup: true,
        decryptedMetadata: { v: 2, pseudonymMap: { PPPP: 'me-user' } }
      },
      { id: 'v1-legacy', isGroup: true, decryptedMetadata: { title: 'legacy' } },
      { id: 'v2-no-map', isGroup: true, decryptedMetadata: { v: 2, generation: 3 } }
    ])
    expect(await resolveSenderIdentityForGroup('v2-ok')).toBe('PPPP')
    expect(await resolveSenderIdentityForGroup('v2-no-map')).toBeUndefined()
    expect(await resolveSenderIdentityForGroup('v1-legacy')).toBeUndefined()
  })

  it('requireGroupSenderIdentity: pseudonym available → returned as-is', () => {
    expect(requireGroupSenderIdentity('PSEUDO-OK', 'conv1')).toBe('PSEUDO-OK')
  })

  it('requireGroupSenderIdentity: no pseudonym → throws clearly, NOT userId/undefined', () => {
    expect(() => requireGroupSenderIdentity(undefined, 'conv-x')).toThrowError(
      /Group sender pseudonym is not available for conv-x/
    )
    expect(() => requireGroupSenderIdentity('', 'conv-y')).toThrowError(/not available/)
  })

  it('source guard: doEncryptMessage uses requireGroupSenderIdentity (no userId fallback)', () => {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const src = readFileSync(path.join(here, '../../utils/crypto.ts'), 'utf8')
    expect(src).toMatch(
      /requireGroupSenderIdentity\(\s*await resolveSenderIdentityForGroup\(conversationId\)/
    )
    expect(src).not.toMatch(/senderIdForServer\s*\?\?/)
  })

  it("guard: the v2 metadata wrapper no longer writes senderId (the author's userId)", () => {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const src = readFileSync(path.join(here, '../../utils/crypto.ts'), 'utf8')
    const wrapper = src.slice(
      src.indexOf("kind: 'group_metadata'"),
      src.indexOf("kind: 'group_metadata'") + 400
    )
    expect(wrapper).not.toMatch(/senderId:/)
    expect(wrapper).toMatch(/senderDeviceKey/)
  })

  it('resolvePseudonymToUserId: resolves correctly; unknown/v1 → undefined', async () => {
    await setConversations([
      {
        id: 'conv1',
        isGroup: true,
        decryptedMetadata: { v: 2, generation: 1, pseudonymMap: { PSEUDO1: 'peer-1' } }
      }
    ])
    expect(resolvePseudonymToUserId('conv1', 'PSEUDO1')).toBe('peer-1')
    expect(resolvePseudonymToUserId('conv1', 'UNKNOWN')).toBeUndefined()
    await setConversations([{ id: 'conv-v1', isGroup: true, decryptedMetadata: {} }])
    expect(resolvePseudonymToUserId('conv-v1', 'PSEUDO1')).toBeUndefined()
  })

  it('rotation contract 26.7.1: new map ≠ old map (full rewrite, unlinkable)', async () => {
    await setConversations([
      {
        id: 'conv1',
        isGroup: true,
        decryptedMetadata: { v: 2, generation: 3, pseudonymMap: { OLDPSEUDO: 'u1' } }
      }
    ])
    const oldMap = getPseudonymMap('conv1')
    const newMap = await generatePseudonymMap(['u1'])
    expect(oldMap).toEqual({ OLDPSEUDO: 'u1' })
    expect(Object.keys(newMap)[0]).not.toBe('OLDPSEUDO')
  })
})

describe('group timer authorization (admin-only)', () => {
  beforeEach(async () => {
    await setConversations([])
  })

  const groupConv = {
    id: 'g1',
    isGroup: true,
    decryptedMetadata: {
      v: 3,
      generation: 1,
      pseudonymMap: { P_ADMIN: 'u-admin', P_MEMBER: 'u-member' },
      members: [
        { userId: 'u-owner', role: 'OWNER', joinedAtGeneration: 1 },
        { userId: 'u-admin', role: 'ADMIN', joinedAtGeneration: 1 },
        { userId: 'u-member', role: 'MEMBER', joinedAtGeneration: 1 }
      ]
    }
  }

  it('1:1 conversations allow either participant', async () => {
    await setConversations([{ id: 'dm1', isGroup: false, participants: [] }])
    expect(canSenderChangeTimer('dm1', 'u1')).toBe(true)
    expect(canSenderChangeTimer('dm1', 'u2')).toBe(true)
  })

  it('group OWNER/ADMIN can change the timer; a MEMBER is rejected', async () => {
    await setConversations([groupConv])
    expect(canSenderChangeTimer('g1', 'u-owner')).toBe(true)
    expect(canSenderChangeTimer('g1', 'u-admin')).toBe(true)
    expect(canSenderChangeTimer('g1', 'P_ADMIN')).toBe(true)
    expect(canSenderChangeTimer('g1', 'u-member')).toBe(false)
    expect(canSenderChangeTimer('g1', 'P_MEMBER')).toBe(false)
  })

  it('falls back to participant roles when v3 members are absent', async () => {
    await setConversations([
      {
        id: 'g2',
        isGroup: true,
        participants: [
          { id: 'u-admin', role: 'ADMIN' },
          { id: 'u-member', role: 'MEMBER' }
        ],
        decryptedMetadata: { v: 2, generation: 1, pseudonymMap: { P_MEMBER: 'u-member' } }
      }
    ])
    expect(isGroupAdminUserId('g2', 'u-admin')).toBe(true)
    expect(canSenderChangeTimer('g2', 'P_MEMBER')).toBe(false)
  })

  it('unknown sender or conversation is rejected', async () => {
    await setConversations([groupConv])
    expect(canSenderChangeTimer('g1', 'u-stranger')).toBe(false)
    expect(canSenderChangeTimer('missing', 'u-admin')).toBe(false)
  })
})

describe('[26.10.5] ephemeral + jittered receipts (lib/groupPseudonyms)', () => {
  beforeEach(async () => {
    ephemeralGroups = []
    await setConversations([])
  })

  it('isEphemeralReceipts: burners are always ephemeral (26.10.7), regular groups default to false', () => {
    expect(isEphemeralReceipts('burner_abc')).toBe(true)
    expect(isEphemeralReceipts('conv-reguler')).toBe(false)
  })

  it('isEphemeralReceipts: a group opted in via settings store → true', () => {
    ephemeralGroups = ['conv-max']
    expect(isEphemeralReceipts('conv-max')).toBe(true)
    expect(isEphemeralReceipts('conv-lain')).toBe(false)
  })

  it('scheduleEphemeralReceipt: delay 0 (maxDelayMs=0) → sends synchronously right away', () => {
    let sent = false
    scheduleEphemeralReceipt('burner_x', 0, () => {
      sent = true
    })
    expect(sent).toBe(true)
  })

  it('scheduleEphemeralReceipt: delay > 0 → terjadwal via setTimeout', () => {
    vi.useFakeTimers()
    try {
      let sent = false
      scheduleEphemeralReceipt('burner_x', 45_000, () => {
        sent = true
      })
      expect(sent).toBe(false)
      vi.advanceTimersByTime(RECEIPT_JITTER_MAX_MS + 1)
      expect(sent).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('RECEIPT_JITTER_MAX_MS: small, must not break read UX (≤60s)', () => {
    expect(RECEIPT_JITTER_MAX_MS).toBeGreaterThan(0)
    expect(RECEIPT_JITTER_MAX_MS).toBeLessThanOrEqual(60_000)
  })
})
