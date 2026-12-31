// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  authorizeMemberMutation,
  authorizeMemberRemoval,
  authorizeMemberLeave,
  authorizeDetailsWrite,
  authorizeKeyRotation,
  authorizeGroupPurge,
  BLIND_AUTH_REQUIRED,
  MEMBERS_REMAIN,
  type GroupAccessDb
} from '../src/utils/groupAccess.js'
import { hashAdminToken } from '../src/utils/adminCapability.js'
import { hashCredentialToken, clearAtRestSecretCacheForTests } from '../src/utils/atRestSecrets.js'

const CONVERSATION_ID = 'conv-1'
const GHOST_CONVERSATION_ID = 'conv-ghost'
const USER_ID = 'user-1'
const GROUP_TOKEN = 'group-secret-token-that-is-long'
const ADMIN_TOKEN = 'admin-secret-token-that-is-long'

interface FakeOptions {
  exists?: boolean
  isGroup?: boolean
  remainingMembers?: number
  adminSecretHash?: string | null
  ownsDeliveryToken?: boolean
  groupTokenExpired?: boolean
}

function fakeDb(options: FakeOptions = {}): {
  db: GroupAccessDb
  calls: {
    conversationSelects: Array<Record<string, unknown>>
    memberCounts: string[]
    membershipQueries: Array<Record<string, unknown>>
  }
} {
  const {
    exists = true,
    isGroup = true,
    remainingMembers = 0,
    adminSecretHash = hashAdminToken(ADMIN_TOKEN),
    ownsDeliveryToken = false,
    groupTokenExpired = false
  } = options

  const calls = {
    conversationSelects: [] as Array<Record<string, unknown>>,
    memberCounts: [] as string[],
    membershipQueries: [] as Array<Record<string, unknown>>
  }

  const db: GroupAccessDb = {
    conversation: {
      async findUnique({ where, select }) {
        calls.conversationSelects.push(select)
        if (!exists || where.id === GHOST_CONVERSATION_ID || where.id !== CONVERSATION_ID)
          return null
        return {
          groupState: isGroup
            ? {
                authSecret: hashCredentialToken(GROUP_TOKEN),
                adminSecretHash,
                groupTokenExpiresAt: groupTokenExpired
                  ? new Date(Date.now() - 60_000)
                  : new Date(Date.now() + 60_000)
              }
            : null
        }
      }
    },
    userHiddenConversation: {
      async findFirst({ where }) {
        calls.membershipQueries.push(where)
        return ownsDeliveryToken ? { id: 'uhc-1' } : null
      },
      async count({ where }) {
        calls.memberCounts.push(where.conversationId)
        return remainingMembers
      }
    }
  }

  return { db, calls }
}

function readsAdminHash(select: Record<string, unknown>): boolean {
  const group = select.groupState as { select?: Record<string, unknown> } | undefined
  return group?.select?.adminSecretHash === true
}

async function withPepper<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.env.NYX_AT_REST_PEPPER
  process.env.NYX_AT_REST_PEPPER = 'test-pepper-group-access'
  clearAtRestSecretCacheForTests()
  try {
    return await fn()
  } finally {
    if (prev === undefined) delete process.env.NYX_AT_REST_PEPPER
    else process.env.NYX_AT_REST_PEPPER = prev
    clearAtRestSecretCacheForTests()
  }
}

const headers = (extra: Record<string, string> = {}) => ({ 'x-group-token': GROUP_TOKEN, ...extra })

test('add/kick member: conversation missing → 404 (no permission semantics)', async () => {
  const { db } = fakeDb({ exists: false })
  assert.deepEqual(await authorizeMemberMutation(db, GHOST_CONVERSATION_ID, headers()), {
    ok: false,
    status: 404,
    error: 'Not found'
  })
})

test('add/kick member: no token, wrong token, or wrong token type → 403 fail-closed', async () => {
  const { db } = fakeDb()
  for (const bad of [
    {},
    { 'x-group-token': '' },
    { 'x-group-token': 'wrong-token' },
    { 'x-group-token': 42 },
    { 'x-group-token': ['a'] }
  ]) {
    assert.deepEqual(
      await authorizeMemberMutation(db, CONVERSATION_ID, bad as Record<string, unknown>),
      {
        ok: false,
        status: 403,
        error: BLIND_AUTH_REQUIRED
      }
    )
  }
})

test('add member: group token past TTL → 403 even if the hash matches', async () => {
  const { db } = fakeDb({ groupTokenExpired: true })
  assert.deepEqual(await authorizeMemberMutation(db, CONVERSATION_ID, headers()), {
    ok: false,
    status: 403,
    error: BLIND_AUTH_REQUIRED
  })
})

test('add/kick member: correct X-Group-Token → ok', async () => {
  const { db, calls } = fakeDb()
  assert.deepEqual(await authorizeMemberMutation(db, CONVERSATION_ID, headers()), { ok: true })
  assert.ok(
    calls.conversationSelects.every((s) => !readsAdminHash(s)),
    'does not read the admin hash'
  )
  assert.equal(calls.memberCounts.length, 0, 'does not count members')
})

test('kick member: group token alone is rejected; correct X-Admin-Token → ok', async () => {
  const { db } = fakeDb()
  assert.deepEqual(await authorizeMemberRemoval(db, CONVERSATION_ID, headers()), {
    ok: false,
    status: 403,
    error: 'ADMIN_AUTH_REQUIRED: Invalid or missing X-Admin-Token'
  })
  assert.deepEqual(
    await authorizeMemberRemoval(db, CONVERSATION_ID, headers({ 'x-admin-token': ADMIN_TOKEN })),
    { ok: true }
  )
  assert.deepEqual(
    await authorizeMemberRemoval(db, GHOST_CONVERSATION_ID, { 'x-admin-token': ADMIN_TOKEN }),
    { ok: false, status: 404, error: 'Not found' }
  )
})

test('leave: conversation missing → still 404 (the second path must not let it through)', async () => {
  const { db } = fakeDb({ exists: false, ownsDeliveryToken: true })
  assert.deepEqual(await authorizeMemberLeave(db, GHOST_CONVERSATION_ID, {}, USER_ID), {
    ok: false,
    status: 404,
    error: 'Not found'
  })
})

test('leave: correct group token → ok without a membership query', async () => {
  const { db, calls } = fakeDb()
  assert.deepEqual(await authorizeMemberLeave(db, CONVERSATION_ID, headers(), USER_ID), {
    ok: true
  })
  assert.equal(calls.membershipQueries.length, 0)
})

test('leave without metadata: own delivery-token row → ok, and lookup uses the sealed value', async () => {
  await withPepper(async () => {
    const { db, calls } = fakeDb({ ownsDeliveryToken: true })
    assert.deepEqual(await authorizeMemberLeave(db, CONVERSATION_ID, {}, USER_ID), { ok: true })

    assert.equal(calls.membershipQueries.length, 1, 'one membership query')
    const where = calls.membershipQueries[0]!
    assert.equal(where.conversationId, CONVERSATION_ID)
    const candidates = (where.userId as { in?: string[] }).in ?? []
    assert.ok(candidates.length > 0, 'lookup must go through routing candidates')
    assert.ok(
      candidates.every((c) => c !== USER_ID),
      'raw userId must not be a query value (docs/28 Tier 1.2)'
    )
  })
})

test('leave: no group token AND no membership row → 403 fail-closed', async () => {
  await withPepper(async () => {
    const { db } = fakeDb({ ownsDeliveryToken: false })
    assert.deepEqual(await authorizeMemberLeave(db, CONVERSATION_ID, {}, USER_ID), {
      ok: false,
      status: 403,
      error: BLIND_AUTH_REQUIRED
    })
  })
})

test('details: 403 for a missing conversation OR wrong token (old contract, not 404)', async () => {
  const { db } = fakeDb()
  assert.deepEqual(await authorizeDetailsWrite(db, GHOST_CONVERSATION_ID, headers()), {
    ok: false,
    status: 403,
    error: BLIND_AUTH_REQUIRED
  })
  assert.deepEqual(await authorizeDetailsWrite(db, CONVERSATION_ID, {}), {
    ok: false,
    status: 403,
    error: BLIND_AUTH_REQUIRED
  })
})

test('details: correct group token validates as a member token without X-Admin-Token', async () => {
  const { db, calls } = fakeDb()
  assert.deepEqual(await authorizeDetailsWrite(db, CONVERSATION_ID, headers()), { ok: true })
  assert.ok(
    calls.conversationSelects.every((s) => !readsAdminHash(s)),
    'details write must not read the admin hash'
  )
})

test('details: a wrong group token does NOT check admin', async () => {
  const { db, calls } = fakeDb()
  await authorizeDetailsWrite(db, CONVERSATION_ID, {
    'x-group-token': 'wrong',
    'x-admin-token': ADMIN_TOKEN
  })
  assert.ok(
    calls.conversationSelects.every((s) => !readsAdminHash(s)),
    'wrong token → the admin hash must not be read'
  )
})

test('details: expired group token → 403 even with an admin token', async () => {
  const { db } = fakeDb({ groupTokenExpired: true })
  assert.deepEqual(
    await authorizeDetailsWrite(db, CONVERSATION_ID, headers({ 'x-admin-token': ADMIN_TOKEN })),
    { ok: false, status: 403, error: BLIND_AUTH_REQUIRED }
  )
})

test('details: NULL admin hash no longer blocks a valid member token', async () => {
  const { db } = fakeDb({ adminSecretHash: null })
  assert.deepEqual(
    await authorizeDetailsWrite(db, CONVERSATION_ID, headers({ 'x-admin-token': ADMIN_TOKEN })),
    { ok: true }
  )
})

test('key rotation: admin-only (no capability → 403, conversation missing → 404)', async () => {
  const { db } = fakeDb()
  assert.deepEqual(await authorizeKeyRotation(db, CONVERSATION_ID, {}), {
    ok: false,
    status: 403,
    error: 'ADMIN_AUTH_REQUIRED: Invalid or missing X-Admin-Token'
  })
  assert.deepEqual(
    await authorizeKeyRotation(
      db,
      GHOST_CONVERSATION_ID,
      headers({ 'x-admin-token': ADMIN_TOKEN })
    ),
    {
      ok: false,
      status: 404,
      error: 'Not found'
    }
  )
  assert.deepEqual(
    await authorizeKeyRotation(db, CONVERSATION_ID, headers({ 'x-admin-token': ADMIN_TOKEN })),
    { ok: true }
  )
})

test('purge: 404 conversation missing, 400 not a group, 403 wrong token', async () => {
  assert.deepEqual(
    await authorizeGroupPurge(
      fakeDb({ exists: false }).db,
      GHOST_CONVERSATION_ID,
      headers({ 'x-admin-token': ADMIN_TOKEN })
    ),
    { ok: false, status: 404, error: 'Not found' }
  )
  assert.deepEqual(
    await authorizeGroupPurge(
      fakeDb({ isGroup: false }).db,
      CONVERSATION_ID,
      headers({ 'x-admin-token': ADMIN_TOKEN })
    ),
    { ok: false, status: 400, error: 'Not a group' }
  )
  assert.deepEqual(
    await authorizeGroupPurge(fakeDb().db, CONVERSATION_ID, { 'x-admin-token': ADMIN_TOKEN }),
    { ok: false, status: 403, error: BLIND_AUTH_REQUIRED }
  )
})

test('purge: no admin capability → 403 and members are NOT counted', async () => {
  const { db, calls } = fakeDb({ remainingMembers: 3 })
  assert.deepEqual(await authorizeGroupPurge(db, CONVERSATION_ID, headers()), {
    ok: false,
    status: 403,
    error: 'ADMIN_AUTH_REQUIRED: Invalid or missing X-Admin-Token'
  })
  assert.equal(calls.memberCounts.length, 0, 'the admin gate must precede the member count')
})

test('purge: members remain → 409 MEMBERS_REMAIN (not ok)', async () => {
  const { db, calls } = fakeDb({ remainingMembers: 1 })
  assert.deepEqual(
    await authorizeGroupPurge(db, CONVERSATION_ID, headers({ 'x-admin-token': ADMIN_TOKEN })),
    {
      ok: false,
      status: 409,
      error: MEMBERS_REMAIN
    }
  )
  assert.deepEqual(calls.memberCounts, [CONVERSATION_ID])
})

test('purge: correct token + admin and zero members → ok (the caller may delete)', async () => {
  const { db, calls } = fakeDb({ remainingMembers: 0 })
  assert.deepEqual(
    await authorizeGroupPurge(db, CONVERSATION_ID, headers({ 'x-admin-token': ADMIN_TOKEN })),
    { ok: true }
  )
  assert.deepEqual(calls.memberCounts, [CONVERSATION_ID])
})
