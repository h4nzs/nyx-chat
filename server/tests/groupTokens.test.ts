// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  evaluateMemberToken,
  groupTokenExpiry,
  groupTokenMatches,
  hashGroupToken,
  isOpaqueToken,
  memberTokenExpiry,
  newOpaqueToken,
  refreshMemberToken,
  rotateGroupToken,
  MEMBER_TOKEN_TTL_MS,
  TOKEN_REFRESH_GRACE_MS,
  type GroupTokenDb
} from '../src/utils/groupTokens.js'

const TOKEN = 'A'.repeat(43)

test('token shape: 43-char base64url, 256-bit random', () => {
  assert.ok(isOpaqueToken(TOKEN))
  assert.ok(!isOpaqueToken('A'.repeat(22)), 'old 128-bit tokens are rejected')
  assert.ok(!isOpaqueToken('A'.repeat(44)))
  assert.ok(!isOpaqueToken('A'.repeat(42) + '+'))
  assert.ok(!isOpaqueToken(undefined))

  const generated = newOpaqueToken()
  assert.ok(isOpaqueToken(generated), 'the new token has the exact shape')
  assert.notEqual(newOpaqueToken(), generated, 'not deterministic')
})

test('hash: SHA-256 hex, deterministik, beda token beda hash', () => {
  const hash = hashGroupToken(TOKEN)
  assert.match(hash, /^[a-f0-9]{64}$/)
  assert.equal(hashGroupToken(TOKEN), hash)
  assert.notEqual(hashGroupToken('B'.repeat(43)), hash)
})

test('groupTokenMatches: only a token whose hash matches (timing-safe compare)', () => {
  const stored = hashGroupToken(TOKEN)
  assert.equal(groupTokenMatches(stored, TOKEN), true)
  assert.equal(groupTokenMatches(stored, 'B'.repeat(43)), false)
  assert.equal(groupTokenMatches(null, TOKEN), false)
  assert.equal(groupTokenMatches(stored, ''), false)
})

test('evaluateMemberToken: epoch mismatch = stale, 24-hour grace, refresh in the last 25%', () => {
  const now = new Date('2026-10-24T12:00:00Z')
  const inDays = (days: number) => new Date(now.getTime() + days * 86_400_000)

  assert.equal(evaluateMemberToken({ tokenEpoch: 2, expiresAt: inDays(7) }, 2, now), 'ok')
  assert.equal(
    evaluateMemberToken({ tokenEpoch: 1, expiresAt: inDays(7) }, 2, now),
    'stale',
    'an old epoch is not revived by a long TTL'
  )
  assert.equal(
    evaluateMemberToken(
      { tokenEpoch: 2, expiresAt: new Date(now.getTime() - TOKEN_REFRESH_GRACE_MS - 1000) },
      2,
      now
    ),
    'stale',
    'expired past grace = dead'
  )
  assert.equal(
    evaluateMemberToken({ tokenEpoch: 2, expiresAt: new Date(now.getTime() - 1000) }, 2, now),
    'refresh',
    'just expired can still pull + refresh'
  )
  assert.equal(
    evaluateMemberToken(
      { tokenEpoch: 2, expiresAt: inDays((MEMBER_TOKEN_TTL_MS / 86_400_000) * 0.2) },
      2,
      now
    ),
    'refresh',
    'TTL left <25% → the client must refresh'
  )
})

function makeDb(initialEpoch = 0): {
  db: GroupTokenDb
  state: { authSecret: string | null; epoch: number; expiresAt: Date | null }
  members: Array<{ id: string; conversationId: string; tokenEpoch: number }>
} {
  const state = {
    authSecret: null as string | null,
    epoch: initialEpoch,
    expiresAt: null as Date | null
  }
  const members = [{ id: 'row-1', conversationId: 'conv-1', tokenEpoch: initialEpoch }]
  const db: GroupTokenDb = {
    conversation: {
      findUnique: async () => ({
        id: 'conv-1',
        groupState: {
          authSecret: state.authSecret,
          groupEpoch: state.epoch,
          groupTokenExpiresAt: state.expiresAt
        }
      })
    },
    groupState: {
      updateMany: async ({ where, data }) => {
        if (where.conversationId !== 'conv-1') return { count: 0 }
        if ((where.authSecret ?? null) !== state.authSecret) return { count: 0 }
        if (typeof data.authSecret === 'string') state.authSecret = data.authSecret
        const increment = (data.groupEpoch as { increment?: number } | undefined)?.increment ?? 0
        state.epoch += increment
        if (data.groupTokenExpiresAt instanceof Date) state.expiresAt = data.groupTokenExpiresAt
        return { count: 1 }
      }
    },
    userHiddenConversation: {
      findUnique: async () => null,
      update: async () => ({}),
      updateMany: async ({ where, data }) => {
        const affected = members.filter((row) => row.conversationId === where.conversationId)
        for (const row of affected) row.tokenEpoch = data.tokenEpoch as number
        return { count: affected.length }
      },
      delete: async () => ({})
    }
  }
  return { db, state, members }
}

test('rotateGroupToken: epoch rises, new token hash stored, old token dies', async () => {
  const { db, state, members } = makeDb(4)
  state.authSecret = hashGroupToken('C'.repeat(43))

  const now = new Date('2026-10-24T00:00:00Z')
  const rotated = await rotateGroupToken(db, 'conv-1', now)
  assert.equal(rotated.epoch, 5, 'epoch increment atomik')
  assert.equal(members[0]!.tokenEpoch, 5, 'member rows move to the new epoch (not stale)')
  assert.ok(isOpaqueToken(rotated.token))
  assert.equal(state.authSecret, hashGroupToken(rotated.token), 'only the hash is stored')
  assert.equal(groupTokenMatches(state.authSecret, rotated.token), true)
  assert.equal(
    groupTokenMatches(state.authSecret, 'C'.repeat(43)),
    false,
    'old-era tokens die immediately'
  )
  assert.equal(rotated.expiresAt.getTime(), groupTokenExpiry(now).getTime(), 'group TTL 24 hours')
  assert.equal(state.expiresAt?.getTime(), rotated.expiresAt.getTime())
})

test('rotateGroupToken: two consecutive rotations yield different epochs', async () => {
  const { db } = makeDb(0)
  const first = await rotateGroupToken(db, 'conv-1')
  const second = await rotateGroupToken(db, 'conv-1')
  assert.equal(first.epoch, 1)
  assert.equal(second.epoch, 2)
  assert.notEqual(first.token, second.token)
})

test('rotateGroupToken: the same client token retries idempotently', async () => {
  const { db, state, members } = makeDb(2)
  const token = 'D'.repeat(43)
  const firstNow = new Date('2026-10-24T00:00:00Z')
  const retryNow = new Date('2026-10-24T01:00:00Z')

  const first = await rotateGroupToken(db, 'conv-1', firstNow, token)
  const retry = await rotateGroupToken(db, 'conv-1', retryNow, token)

  assert.equal(first.token, token)
  assert.equal(first.epoch, 3)
  assert.equal(retry.epoch, 3, 'a retry must not raise the epoch again')
  assert.equal(retry.expiresAt.getTime(), first.expiresAt.getTime())
  assert.equal(state.authSecret, hashGroupToken(token))
  assert.equal(members[0]!.tokenEpoch, 3)
})

test('rotateGroupToken: a different client token rotates again', async () => {
  const { db } = makeDb(0)
  const first = await rotateGroupToken(db, 'conv-1', new Date(), 'D'.repeat(43))
  const second = await rotateGroupToken(db, 'conv-1', new Date(), 'E'.repeat(43))
  assert.equal(first.epoch, 1)
  assert.equal(second.epoch, 2)
  assert.notEqual(first.token, second.token)
})

test('rotateGroupToken: rejects a malformed client token', async () => {
  const { db } = makeDb(0)
  await assert.rejects(
    () => rotateGroupToken(db, 'conv-1', new Date(), 'short'),
    /INVALID_GROUP_TOKEN/
  )
})

test('refreshMemberToken: sliding TTL, does not change epoch/hash', async () => {
  let updated: Record<string, unknown> | null = null
  const db = {
    conversation: {
      findUnique: async () => null
    },
    groupState: {
      updateMany: async () => ({ count: 0 })
    },
    userHiddenConversation: {
      findUnique: async () => null,
      update: async ({ where, data }) => {
        assert.equal(where.id, 'row-1')
        updated = data as Record<string, unknown>
        return {}
      },
      updateMany: async () => ({ count: 0 }),
      delete: async () => ({})
    }
  } as GroupTokenDb

  const now = new Date('2026-10-24T00:00:00Z')
  const { expiresAt } = await refreshMemberToken(db, 'row-1', now)
  assert.equal(expiresAt.getTime(), memberTokenExpiry(now).getTime())
  assert.deepEqual(updated, { expiresAt })
})
