// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest'

const kvStore = new Map<string, { key: string; value: unknown }>()
const conversationState = { conversations: [] as unknown[] }
const authState = { user: { id: 'me' } as { id: string } | null }

vi.mock('@lib/storage/sqliteMessages', () => ({
  openSqliteKvStore: async () => ({
    get: async (key: string) => kvStore.get(key)?.value,
    put: async (row: { key: string; value: unknown }) => {
      kvStore.set(row.key, row)
    },
    delete: async (key: string) => {
      kvStore.delete(key)
    },
    deleteByPrefix: async (prefix: string) => {
      for (const key of kvStore.keys()) if (key.startsWith(prefix)) kvStore.delete(key)
    },
    clear: async () => {
      kvStore.clear()
    },
    keys: async () => [...kvStore.keys()]
  })
}))

vi.mock('@lib/keychainDb', () => ({
  encryptValueAtRest: vi.fn(
    async (value: string) => 'ENC1:' + Buffer.from(value, 'utf8').toString('base64')
  ),
  decryptValueAtRest: vi.fn(async (stored: string) =>
    stored.startsWith('ENC1:') ? Buffer.from(stored.slice(5), 'base64').toString('utf8') : null
  )
}))

vi.mock('@store/conversation', () => ({
  useConversationStore: { getState: () => conversationState }
}))

vi.mock('@store/auth', () => ({
  useAuthStore: { getState: () => authState }
}))

vi.mock('@nyx/shared', () => ({
  getParticipantUserId: (p: { userId?: string; id?: string }) => p.userId ?? p.id ?? ''
}))

vi.mock('@lib/ktSubject', () => ({
  resolvePeerUsername: vi.fn(async () => undefined),
  clearKtSubjectCache: vi.fn()
}))

import {
  acceptPendingPeerIdentity,
  clearPeerIdentityTrust,
  getPeerIdentityTrust,
  hasPendingIdentityChangeForConversation,
  hasPendingPeerIdentityChange,
  listKtUnavailablePeers,
  listPendingPeerIdentityChanges,
  observePeerIdentityKey,
  onKtVerdictChange
} from '../peerIdentityTrust'

const PEER = 'peer-1'
const KEY_A = 'identity-key-A'
const KEY_B = 'identity-key-B'

beforeEach(async () => {
  await clearPeerIdentityTrust()
  kvStore.clear()
  conversationState.conversations = []
  authState.user = { id: 'me' }
})

describe('peer identity pin (TOFU)', () => {
  it('first key = new, the pin is stored ENCRYPTED (not plaintext)', async () => {
    expect(await observePeerIdentityKey(PEER, KEY_A)).toEqual({ status: 'new' })
    const record = await getPeerIdentityTrust(PEER)
    expect(record?.trustedKey).toBe(KEY_A)

    const stored = kvStore.get('nyx_peer_identity_v1')
    expect(typeof stored?.value).toBe('string')
    expect(String(stored?.value).startsWith('ENC1:')).toBe(true)
    expect(String(stored?.value)).not.toContain(KEY_A)
  })

  it('same key = unchanged (does not rewrite the pin)', async () => {
    await observePeerIdentityKey(PEER, KEY_A)
    expect(await observePeerIdentityKey(PEER, KEY_A)).toEqual({ status: 'unchanged' })
    expect((await getPeerIdentityTrust(PEER))?.trustedKey).toBe(KEY_A)
  })

  it('key changed = changed BUT the old pin is NOT overwritten (main regression)', async () => {
    await observePeerIdentityKey(PEER, KEY_A)
    const observation = await observePeerIdentityKey(PEER, KEY_B)
    expect(observation).toMatchObject({ status: 'changed', trustedKey: KEY_A, pendingKey: KEY_B })

    const record = await getPeerIdentityTrust(PEER)
    expect(record?.trustedKey).toBe(KEY_A)
    expect(record?.pendingKey).toBe(KEY_B)
    expect(record?.changedAt).toBeGreaterThan(0)
  })

  it('REPEATED changes are still detected (warnings used to fire only once)', async () => {
    await observePeerIdentityKey(PEER, KEY_A)
    await observePeerIdentityKey(PEER, KEY_B)
    expect((await observePeerIdentityKey(PEER, 'identity-key-C')).status).toBe('changed')
    expect((await getPeerIdentityTrust(PEER))?.trustedKey).toBe(KEY_A)
  })

  it('a pending change is visible to the send gate & registered for the banner', async () => {
    await observePeerIdentityKey(PEER, KEY_A)
    expect(await hasPendingPeerIdentityChange(PEER)).toBe(false)

    await observePeerIdentityKey(PEER, KEY_B)
    expect(await hasPendingPeerIdentityChange(PEER)).toBe(true)

    const pending = await listPendingPeerIdentityChanges()
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({ peerId: PEER, previousKey: KEY_A, pendingKey: KEY_B })
  })

  it('accepting a new key moves the pin + saves history, then opens the gate', async () => {
    await observePeerIdentityKey(PEER, KEY_A)
    await observePeerIdentityKey(PEER, KEY_B)

    expect(await acceptPendingPeerIdentity(PEER)).toBe(KEY_B)
    const record = await getPeerIdentityTrust(PEER)
    expect(record?.trustedKey).toBe(KEY_B)
    expect(record?.previousKey).toBe(KEY_A)
    expect(record?.pendingKey).toBeUndefined()
    expect(await hasPendingPeerIdentityChange(PEER)).toBe(false)
    expect(await acceptPendingPeerIdentity(PEER)).toBeNull()
  })

  it('key matches the pin again = pending is cleared (no false gate)', async () => {
    await observePeerIdentityKey(PEER, KEY_A)
    await observePeerIdentityKey(PEER, KEY_B)
    expect(await observePeerIdentityKey(PEER, KEY_A)).toEqual({ status: 'unchanged' })
    expect(await hasPendingPeerIdentityChange(PEER)).toBe(false)
  })

  it('1:1 conversation gate: a peer with a pending change is blocked, groups are ignored', async () => {
    await observePeerIdentityKey(PEER, KEY_A)
    await observePeerIdentityKey(PEER, KEY_B)

    conversationState.conversations = [
      { id: 'conv-1', isGroup: false, participants: [{ userId: PEER }, { userId: 'me' }] },
      { id: 'conv-2', isGroup: true, participants: [{ userId: PEER }, { userId: 'me' }] }
    ]
    expect(await hasPendingIdentityChangeForConversation('conv-1')).toBe(true)
    expect(await hasPendingIdentityChangeForConversation('conv-2')).toBe(false)

    await acceptPendingPeerIdentity(PEER)
    expect(await hasPendingIdentityChangeForConversation('conv-1')).toBe(false)
  })
})

describe('peer identity pin vs the Key Transparency log', () => {
  const LOG_KEY = 'aa'.repeat(32)
  const mismatchCheck = vi.fn(async () => ({
    status: 'mismatch',
    keyVersion: 2,
    logPqIdentityKey: LOG_KEY
  }))

  it('a mismatch on the first contact blocks sending + is recorded (not pinned silently)', async () => {
    const observation = await observePeerIdentityKey(PEER, KEY_A, {
      username: 'alice',
      checkKeyTransparency: mismatchCheck,
      now: 1_000
    })

    expect(observation).toEqual({
      status: 'changed',
      trustedKey: KEY_A,
      pendingKey: KEY_A,
      source: 'kt'
    })

    const record = await getPeerIdentityTrust(PEER)
    expect(record?.ktMismatch).toEqual({ servedKey: KEY_A, logKey: LOG_KEY, at: 1_000 })
    expect(record?.ktVerifiedAt).toBeUndefined()

    expect(await hasPendingPeerIdentityChange(PEER)).toBe(true)
    const pending = await listPendingPeerIdentityChanges()
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({ peerId: PEER, pendingKey: KEY_A, source: 'kt' })
  })

  it('user acceptance clears the mismatch (gate opens after manual verification)', async () => {
    await observePeerIdentityKey(PEER, KEY_A, {
      username: 'alice',
      checkKeyTransparency: mismatchCheck
    })
    expect(await acceptPendingPeerIdentity(PEER)).toBe(KEY_A)

    const record = await getPeerIdentityTrust(PEER)
    expect(record?.ktMismatch).toBeUndefined()
    expect(record?.ktLastVerdict).toBe('mismatch-acknowledged')
    expect(await hasPendingPeerIdentityChange(PEER)).toBe(false)
    expect(await acceptPendingPeerIdentity(PEER)).toBeNull()
  })

  it('log confirmation records ktVerifiedAt and does NOT call the log again within the TTL', async () => {
    const confirmed = vi.fn(async () => ({ status: 'confirmed', keyVersion: 1 }))
    await observePeerIdentityKey(PEER, KEY_A, {
      username: 'alice',
      checkKeyTransparency: confirmed,
      now: 1_000
    })
    expect((await getPeerIdentityTrust(PEER))?.ktVerifiedAt).toBe(1_000)
    expect(confirmed).toHaveBeenCalledTimes(1)

    await observePeerIdentityKey(PEER, KEY_A, {
      username: 'alice',
      checkKeyTransparency: confirmed,
      now: 2_000
    })
    expect(confirmed).toHaveBeenCalledTimes(1)

    await observePeerIdentityKey(PEER, KEY_A, {
      username: 'alice',
      checkKeyTransparency: confirmed,
      now: 1_000 + 25 * 60 * 60 * 1000
    })
    expect(confirmed).toHaveBeenCalledTimes(2)
  })

  it('a mismatch on a new key carries the kt source in the pending list', async () => {
    await observePeerIdentityKey(PEER, KEY_A, {
      username: 'alice',
      checkKeyTransparency: mismatchCheck
    })
    const record = await getPeerIdentityTrust(PEER)
    expect(record?.trustedKey).toBe(KEY_A)

    const confirmed = vi.fn(async () => ({ status: 'confirmed', keyVersion: 3 }))
    const observation = await observePeerIdentityKey(PEER, KEY_B, {
      username: 'alice',
      checkKeyTransparency: confirmed
    })
    expect(observation).toMatchObject({ status: 'changed', pendingKey: KEY_B, source: 'tofu' })
    const after = await getPeerIdentityTrust(PEER)
    expect(after?.trustedKey).toBe(KEY_A)
    expect(after?.ktMismatch).toBeUndefined()
  })

  it('unknown username = unknown-subject: TOFU as before KT (no false gate, verdict recorded)', async () => {
    const check = vi.fn(async () => ({ status: 'confirmed', keyVersion: 1 }))
    const observation = await observePeerIdentityKey(PEER, KEY_A, {
      checkKeyTransparency: check,
      now: 2_000
    })

    expect(observation).toEqual({ status: 'new' })
    expect(check).not.toHaveBeenCalled()
    const record = await getPeerIdentityTrust(PEER)
    expect(record?.trustedKey).toBe(KEY_A)
    expect(record?.ktLastVerdict).toBe('unknown-subject')
    expect(record?.ktCheckedAt).toBe(2_000)
    expect(await hasPendingPeerIdentityChange(PEER)).toBe(false)
  })

  it('unverifiable is fail-open and recorded on the pin (no false gate)', async () => {
    const check = vi.fn(async () => ({ status: 'unverifiable', reason: 'stale anchor' }))
    const observation = await observePeerIdentityKey(PEER, KEY_A, {
      username: 'alice',
      checkKeyTransparency: check,
      now: 3_000
    })

    expect(observation).toEqual({ status: 'new' })
    const record = await getPeerIdentityTrust(PEER)
    expect(record?.trustedKey).toBe(KEY_A)
    expect(record?.ktLastVerdict).toBe('unverifiable')
    expect(record?.ktCheckedAt).toBe(3_000)
    expect(record?.ktMismatch).toBeUndefined()
    expect(await hasPendingPeerIdentityChange(PEER)).toBe(false)
    expect(await listKtUnavailablePeers()).toContainEqual({ peerId: PEER, checkedAt: 3_000 })
  })
})

describe('KT verdict notification', () => {
  it('a new verdict and a verdict change trigger the listener; the same verdict does not', async () => {
    const seen: string[] = []
    const unsubscribe = onKtVerdictChange((peerId) => seen.push(peerId))
    try {
      const unavailable = vi.fn(async () => ({ status: 'unavailable' }))
      await observePeerIdentityKey(PEER, KEY_A, {
        username: 'alice',
        checkKeyTransparency: unavailable
      })
      expect(seen).toEqual([PEER])

      await observePeerIdentityKey(PEER, KEY_A, {
        username: 'alice',
        checkKeyTransparency: unavailable
      })
      expect(seen).toEqual([PEER])

      const confirmed = vi.fn(async () => ({ status: 'confirmed', keyVersion: 1 }))
      await observePeerIdentityKey(PEER, KEY_A, {
        username: 'alice',
        checkKeyTransparency: confirmed
      })
      expect(seen).toEqual([PEER, PEER])
    } finally {
      unsubscribe()
    }
  })

  it('unsubscribe stops notifications', async () => {
    const seen: string[] = []
    const unsubscribe = onKtVerdictChange((peerId) => seen.push(peerId))
    unsubscribe()

    const confirmed = vi.fn(async () => ({ status: 'confirmed', keyVersion: 1 }))
    await observePeerIdentityKey(PEER, KEY_A, {
      username: 'alice',
      checkKeyTransparency: confirmed
    })

    expect(seen).toEqual([])
  })
})
