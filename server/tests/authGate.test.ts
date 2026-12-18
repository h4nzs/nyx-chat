// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import {
  evaluateTokenGate,
  revokeUserTokens,
  SUSPENDED_ERROR,
  TOKEN_REVOCATION_TTL_SECONDS,
  type TokenGateDb,
  type TokenGateRedis
} from '../src/utils/authGate.js'
import { identityKey } from '../src/utils/redisIdentity.js'

const here = path.dirname(fileURLToPath(import.meta.url))

type FakeRedis = TokenGateRedis & { store: Map<string, string>; getThrows?: boolean }

function fakeRedis(opts: { store?: Record<string, string>; getThrows?: boolean } = {}): FakeRedis {
  const store = new Map<string, string>(Object.entries(opts.store ?? {}))
  return {
    store,
    getThrows: opts.getThrows,
    async get(key: string): Promise<string | null> {
      if (opts.getThrows) throw new Error('redis down')
      return store.get(key) ?? null
    },
    async setEx(key: string, _seconds: number, value: string): Promise<unknown> {
      store.set(key, value)
      return 'OK'
    }
  }
}

function fakeDb(
  user: { bannedAt: Date | null; banReason: string | null } | null,
  opts: { throws?: boolean } = {}
): TokenGateDb & { calls: number } {
  const db = {
    calls: 0,
    user: {
      async findUnique(): Promise<{ bannedAt: Date | null; banReason: string | null } | null> {
        db.calls += 1
        if (opts.throws) throw new Error('db down')
        return user
      }
    }
  }
  return db
}

test('a revoked jti is rejected 401 without touching the DB', async () => {
  const redis = fakeRedis({ store: { 'revoked_jti:j1': '1' } })
  const db = fakeDb(null)

  const gate = await evaluateTokenGate({ id: 'u1', jti: 'j1' }, { redis, db })

  assert.equal(gate.ok, false)
  assert.equal(gate.ok === false && gate.status, 401)
  assert.equal(db.calls, 0, 'the blacklist alone is enough')
})

test('an access token issued before recovery is rejected through the watermark', async () => {
  const key = identityKey('tokens_revoked_after', 'u1')
  const redis = fakeRedis({ store: { [key]: '1700000100' } })
  const db = fakeDb(null)

  const old = await evaluateTokenGate({ id: 'u1', iat: 1_700_000_099 }, { redis, db })
  assert.equal(old.ok, false)
  assert.equal(old.ok === false && old.status, 401)

  const fresh = await evaluateTokenGate({ id: 'u1', iat: 1_700_000_100 }, { redis, db })
  assert.equal(fresh.ok, true, 'a token issued in the recovery second does not die')
})

test('a token issued before revokeUserTokens is rejected through the watermark', async () => {
  const redis = fakeRedis()
  await revokeUserTokens(redis, 'u1', 1_700_000_100)

  assert.equal(TOKEN_REVOCATION_TTL_SECONDS, 16 * 60)
  assert.equal(redis.store.get(identityKey('tokens_revoked_after', 'u1')), '1700000100')

  const old = await evaluateTokenGate({ id: 'u1', iat: 1_700_000_099 }, { redis, db: fakeDb(null) })
  assert.equal(old.ok, false)
  assert.equal(old.ok === false && old.status, 401)

  const fresh = await evaluateTokenGate(
    { id: 'u1', iat: 1_700_000_100 },
    { redis, db: fakeDb(null) }
  )
  assert.equal(fresh.ok, true)
})

test('wiring: logout, logout-all, session revocation and device removal set the watermark', () => {
  const auth = readFileSync(path.join(here, '../src/routes/auth.ts'), 'utf8')
  const sessions = readFileSync(path.join(here, '../src/routes/sessions.ts'), 'utf8')
  const users = readFileSync(path.join(here, '../src/routes/users.ts'), 'utf8')

  const logoutAll = auth.slice(auth.indexOf("router.post('/logout-all'"))
  assert.match(logoutAll, /revokeUserTokens\(redisClient/)
  const logout = auth.slice(auth.indexOf("router.post('/logout'"))
  assert.match(logout, /revokeUserTokens\(redisClient/)
  assert.match(sessions, /revokeUserTokens\(redisClient/)
  assert.match(users, /revokeUserTokens\(redisClient/)
})

test('recovery wiring: the old bundle cache and PIR snapshot are dropped', () => {
  const src = readFileSync(path.join(here, '../src/routes/auth.ts'), 'utf8')
  const start = src.search(/router\.post\(\s*'\/recover'/)
  const end = src.search(/router\.post\(\s*'\/link\/claim'/)
  const route = src.slice(start, end)

  assert.ok(start >= 0 && end > start, 'the recovery route must exist')
  assert.match(route, /cache:keys:bundle/, 'the old bundle cache must be deleted')
  assert.match(route, /cache:keys:public/, 'the old public key cache must be deleted')
  assert.match(route, /markPirSnapshotDirty\('recovery'\)/, 'PIR must be marked stale')
})

test('ban status from cache is rejected 403 without a DB query', async () => {
  const redis = fakeRedis({ store: { 'ban_status:u1': 'BANNED' } })
  const db = fakeDb(null)

  const gate = await evaluateTokenGate({ id: 'u1' }, { redis, db })

  assert.equal(gate.ok, false)
  assert.equal(gate.ok === false && gate.status, 403)
  assert.equal(gate.ok === false && gate.error, SUSPENDED_ERROR)
  assert.equal(db.calls, 0)
})

test('cache miss: ban from the DB is rejected 403 with its reason, then cached', async () => {
  const redis = fakeRedis()
  const db = fakeDb({ bannedAt: new Date(), banReason: 'spam' })

  const gate = await evaluateTokenGate({ id: 'u1' }, { redis, db })

  assert.equal(gate.ok, false)
  assert.equal(gate.ok === false && gate.reason, 'spam')
  assert.equal(redis.store.get('ban_status:u1'), 'BANNED')
})

test('clean user: passes and the OK status is cached', async () => {
  const redis = fakeRedis()
  const db = fakeDb({ bannedAt: null, banReason: null })

  const gate = await evaluateTokenGate({ id: 'u1' }, { redis, db })

  assert.equal(gate.ok, true)
  assert.equal(db.calls, 1)
  assert.equal(redis.store.get('ban_status:u1'), 'OK')
})

test('Redis down: the blacklist is skipped, bans are still checked via the DB', async () => {
  const redis = fakeRedis({ getThrows: true })
  const db = fakeDb({ bannedAt: new Date(), banReason: null })

  const gate = await evaluateTokenGate({ id: 'u1', jti: 'j1' }, { redis, db })

  assert.equal(gate.ok, false)
  assert.equal(gate.ok === false && gate.status, 403)
  assert.equal(gate.ok === false && gate.reason, undefined)
})

test('Redis AND DB down: passes (fail-open), not a total outage', async () => {
  const redis = fakeRedis({ getThrows: true })
  const db = fakeDb(null, { throws: true })

  const gate = await evaluateTokenGate({ id: 'u1', jti: 'j1' }, { redis, db })

  assert.equal(gate.ok, true)
})
