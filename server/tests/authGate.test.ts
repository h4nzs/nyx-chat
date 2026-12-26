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
  TOKEN_REVOCATION_TTL_SECONDS,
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

test('a revoked jti is rejected 401', async () => {
  const redis = fakeRedis({ store: { 'revoked_jti:j1': '1' } })

  const gate = await evaluateTokenGate({ id: 'u1', jti: 'j1' }, { redis })

  assert.equal(gate.ok, false)
  assert.equal(gate.ok === false && gate.status, 401)
})

test('a token issued milliseconds before the revocation watermark is rejected', async () => {
  const key = identityKey('tokens_revoked_after', 'u1')
  const redis = fakeRedis({ store: { [key]: '1700000100250' } })

  const old = await evaluateTokenGate({ id: 'u1', iatMs: 1_700_000_100_100 }, { redis })
  assert.equal(old.ok, false)
  assert.equal(old.ok === false && old.status, 401)

  const fresh = await evaluateTokenGate({ id: 'u1', iatMs: 1_700_000_100_250 }, { redis })
  assert.equal(fresh.ok, true, 'a token issued after the revocation watermark does not die')
})

test('a token issued before revokeUserTokens is rejected through the ms watermark', async () => {
  const redis = fakeRedis()
  await revokeUserTokens(redis, 'u1', 1_700_000_100_500)

  assert.equal(TOKEN_REVOCATION_TTL_SECONDS, 16 * 60)
  assert.equal(redis.store.get(identityKey('tokens_revoked_after', 'u1')), '1700000100500')

  const old = await evaluateTokenGate({ id: 'u1', iatMs: 1_700_000_100_499 }, { redis })
  assert.equal(old.ok, false)
  assert.equal(old.ok === false && old.status, 401)

  const sameSecond = await evaluateTokenGate({ id: 'u1', iatMs: 1_700_000_100_100 }, { redis })
  assert.equal(sameSecond.ok, false, 'a same-second token before logout is rejected')

  const fresh = await evaluateTokenGate({ id: 'u1', iatMs: 1_700_000_100_500 }, { redis })
  assert.equal(fresh.ok, true)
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

test('Redis down: the blacklist is skipped and the token passes', async () => {
  const redis = fakeRedis({ getThrows: true })

  const gate = await evaluateTokenGate({ id: 'u1', jti: 'j1' }, { redis })

  assert.equal(gate.ok, true)
})
