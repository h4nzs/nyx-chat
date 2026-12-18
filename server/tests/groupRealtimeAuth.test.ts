// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

import {
  authorizeGroupSystemWrite,
  MAX_METADATA_TARGETS,
  type GroupRealtimeAuthDb
} from '../src/utils/groupRealtimeAuth.js'
import { sealAtRest } from '../src/utils/atRestSecrets.js'

function adminHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

interface FakeOptions {
  missing?: boolean
  isGroup?: boolean
  adminToken?: string
  members?: string[]
  groupEpoch?: number
  memberEpoch?: number
  memberExpiresAt?: Date
}

async function makeDb(opts: FakeOptions): Promise<GroupRealtimeAuthDb> {
  const sealed = new Map<string, string>()
  for (const member of opts.members ?? []) {
    sealed.set(await sealAtRest(member), member)
  }
  const rows = Array.from(sealed.keys()).map((userId) => ({ userId }))
  const adminSecretHash = opts.adminToken ? adminHash(opts.adminToken) : null
  const memberRow = {
    id: 'row',
    tokenEpoch: opts.memberEpoch ?? 0,
    expiresAt: opts.memberExpiresAt ?? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
  }

  const userHiddenConversation = {
    async findFirst(args: { where: Record<string, unknown> }) {
      const where = args.where as { userId?: { in?: string[] } }
      const candidates = where.userId?.in ?? []
      return candidates.some((candidate) => sealed.has(candidate)) ? memberRow : null
    },
    async findMany(args: { where: Record<string, unknown> }) {
      const where = args.where as { userId?: { in?: string[] } }
      const candidates = new Set(where.userId?.in ?? [])
      return rows.filter((row) => candidates.has(row.userId))
    }
  }

  return {
    conversation: {
      async findUnique() {
        if (opts.missing) return null
        return {
          id: 'c1',
          groupState:
            (opts.isGroup ?? true) ? { adminSecretHash, groupEpoch: opts.groupEpoch ?? 0 } : null
        }
      }
    },
    userHiddenConversation
  } as unknown as GroupRealtimeAuthDb
}

test('conversation missing → not_found (no writes)', async () => {
  const db = await makeDb({ missing: true, members: ['u1'] })
  const decision = await authorizeGroupSystemWrite(db, { userId: 'u1', conversationId: 'c1' })
  assert.deepEqual(decision, { ok: false, reason: 'not_found' })
})

test('1:1 conversation rejected — this event is for groups only', async () => {
  const db = await makeDb({ isGroup: false, members: ['u1'] })
  const decision = await authorizeGroupSystemWrite(db, { userId: 'u1', conversationId: 'c1' })
  assert.deepEqual(decision, { ok: false, reason: 'not_group' })
})

test('not a member & no admin token → unauthorized (scenario F-02)', async () => {
  const db = await makeDb({ members: ['u-member'] })
  const decision = await authorizeGroupSystemWrite(db, {
    userId: 'u-attacker',
    conversationId: 'c1'
  })
  assert.deepEqual(decision, { ok: false, reason: 'unauthorized' })
})

test('group members may write', async () => {
  const db = await makeDb({ members: ['u1', 'u2'] })
  const decision = await authorizeGroupSystemWrite(db, { userId: 'u1', conversationId: 'c1' })
  assert.equal(decision.ok, true)
})

test('the group creator passes via admin capability token (no membership row yet)', async () => {
  const db = await makeDb({ members: ['u-member'], adminToken: 'admin-token' })
  const creator = await authorizeGroupSystemWrite(db, {
    userId: 'u-creator',
    conversationId: 'c1',
    adminCapabilityToken: 'admin-token'
  })
  assert.equal(creator.ok, true)
})

test('a wrong admin token grants no access', async () => {
  const db = await makeDb({ members: ['u-member'], adminToken: 'admin-token' })
  const decision = await authorizeGroupSystemWrite(db, {
    userId: 'u-attacker',
    conversationId: 'c1',
    adminCapabilityToken: 'token-palsu'
  })
  assert.deepEqual(decision, { ok: false, reason: 'unauthorized' })
})

test('requireAdmin: an ordinary member cannot write admin-only events', async () => {
  const db = await makeDb({ members: ['u-member'], adminToken: 'admin-token' })
  const decision = await authorizeGroupSystemWrite(db, {
    userId: 'u-member',
    conversationId: 'c1',
    requireAdmin: true
  })
  assert.deepEqual(decision, { ok: false, reason: 'unauthorized' })
})

test('requireAdmin: a valid admin capability token is allowed', async () => {
  const db = await makeDb({ members: ['u-member'], adminToken: 'admin-token' })
  const decision = await authorizeGroupSystemWrite(db, {
    userId: 'u-admin',
    conversationId: 'c1',
    adminCapabilityToken: 'admin-token',
    requireAdmin: true
  })
  assert.equal(decision.ok, true)
})

test('N-03: an expired membership row past grace → not a member', async () => {
  const db = await makeDb({
    members: ['u-old'],
    memberExpiresAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
  })
  const decision = await authorizeGroupSystemWrite(db, {
    userId: 'u-old',
    conversationId: 'c1'
  })
  assert.deepEqual(decision, { ok: false, reason: 'unauthorized' })
})

test('N-03: token epoch does not match the group (kick/rotation) → not a member', async () => {
  const db = await makeDb({ members: ['u-kicked'], groupEpoch: 2, memberEpoch: 1 })
  const decision = await authorizeGroupSystemWrite(db, {
    userId: 'u-kicked',
    conversationId: 'c1'
  })
  assert.deepEqual(decision, { ok: false, reason: 'unauthorized' })
})

test('notification targets are filtered to real members, excess is trimmed', async () => {
  const members = ['u1', 'u2', 'u3']
  const db = await makeDb({ members })
  const strangers = Array.from({ length: MAX_METADATA_TARGETS + 50 }, (_, i) => `ghost-${i}`)
  const decision = await authorizeGroupSystemWrite(db, {
    userId: 'u1',
    conversationId: 'c1',
    targetRecipients: ['u2', 'ghost-0', 'u3', 'u1', ...strangers]
  })
  assert.equal(decision.ok, true)
  assert.deepEqual(decision.ok === true ? decision.allowedTargets : [], ['u2', 'u3', 'u1'])
})
