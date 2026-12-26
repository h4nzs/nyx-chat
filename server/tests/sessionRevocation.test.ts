// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { revokeSessionFamily, type RevocableToken } from '../src/utils/sessionRevocation.js'

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8')

const NOW = 1_700_000_000_000

test('every session-revocation path uses the shared revocation helper', () => {
  for (const file of [
    '../src/routes/sessions.ts',
    '../src/routes/users.ts',
    '../src/routes/auth.ts'
  ]) {
    assert.match(
      read(file),
      /revokeSessionAccess\(/,
      `${file} must use revokeSessionAccess (watermark, JTI, device, epochs)`
    )
  }
  assert.match(
    read('../src/routes/users.ts'),
    /cache:keys:bundle/,
    'device removal drops the key cache'
  )
})

function fakeDb(opts: {
  token: RevocableToken | null
  family: Array<{ jti: string; expiresAt: number }>
}) {
  const updateManyCalls: Array<{ where: unknown; data: unknown }> = []
  const db = {
    refreshToken: {
      findUnique: async () => opts.token,
      updateMany: async (args: { where: unknown; data: unknown }) => {
        updateManyCalls.push(args)
        return { count: 2 }
      },
      findMany: async () => opts.family
    }
  }
  return { db, updateManyCalls }
}

test("rejects another user's jti with 404 and no mutation", async () => {
  const { db, updateManyCalls } = fakeDb({
    token: {
      jti: 'j1',
      familyId: 'f1',
      deviceId: 'd1',
      expiresAt: NOW + 1000,
      device: { userId: 'other-user' }
    },
    family: []
  })
  let blacklisted = 0

  await assert.rejects(
    () =>
      revokeSessionFamily(db, { jti: 'j1', userId: 'me', now: NOW }, async () => {
        blacklisted++
      }),
    (err: unknown) => {
      const e = err as { status?: number }
      assert.equal(e.status, 404)
      return true
    }
  )
  assert.equal(updateManyCalls.length, 0, 'there must be no updateMany')
  assert.equal(blacklisted, 0, 'there must be no blacklist')
})

test('jti not found → 404', async () => {
  const { db } = fakeDb({ token: null, family: [] })
  await assert.rejects(
    () => revokeSessionFamily(db, { jti: 'missing', userId: 'me', now: NOW }, async () => {}),
    (err: unknown) => (err as { status?: number }).status === 404
  )
})

test('success: revoke the whole family & blacklist only non-expired JTIs', async () => {
  const { db, updateManyCalls } = fakeDb({
    token: {
      jti: 'j1',
      familyId: 'f1',
      deviceId: 'd1',
      expiresAt: NOW + 1000,
      device: { userId: 'me' }
    },
    family: [
      { jti: 'j1', expiresAt: NOW + 60_000 },
      { jti: 'j2', expiresAt: NOW - 5_000 },
      { jti: 'j3', expiresAt: NOW + 30_000 }
    ]
  })
  const blacklisted: Array<{ jti: string; ttl: number }> = []

  const result = await revokeSessionFamily(
    db,
    { jti: 'j1', userId: 'me', now: NOW },
    async (jti, ttl) => {
      blacklisted.push({ jti, ttl })
    }
  )

  assert.equal(updateManyCalls.length, 1)
  assert.deepEqual(updateManyCalls[0]!.where, { familyId: 'f1', revokedAt: null })
  assert.deepEqual((updateManyCalls[0]!.data as { revokedAt: Date }).revokedAt.getTime(), NOW)

  assert.deepEqual(
    blacklisted.map((b) => b.jti),
    ['j1', 'j3']
  )
  assert.equal(blacklisted[0]!.ttl, 60)
  assert.equal(blacklisted[1]!.ttl, 30)
  assert.deepEqual(result, { deviceId: 'd1', familyId: 'f1', revokedJtis: ['j1', 'j3'] })
})
