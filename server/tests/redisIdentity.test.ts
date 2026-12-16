// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import {
  clearAtRestSecretCacheForTests,
  pepperedIdentifier,
  sealAtRest
} from '../src/utils/atRestSecrets.js'
import { handleKeySync, type RealtimeContext } from '../src/network/realtimeHandlers.js'
import {
  identityKey,
  identityMatches,
  identityTag,
  openIdentity,
  openIdentityMembers,
  sealIdentity
} from '../src/utils/redisIdentity.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (p: string) => readFileSync(path.join(here, p), 'utf8')

async function withPepper<T>(pepper: string, fn: () => T | Promise<T>): Promise<T> {
  const prev = process.env.NYX_AT_REST_PEPPER
  process.env.NYX_AT_REST_PEPPER = pepper
  clearAtRestSecretCacheForTests()
  try {
    return await fn()
  } finally {
    if (prev === undefined) delete process.env.NYX_AT_REST_PEPPER
    else process.env.NYX_AT_REST_PEPPER = prev
    clearAtRestSecretCacheForTests()
  }
}

test('identityTag: deterministic, domain-separated, does not contain userId', async () => {
  await withPepper('p-redis', () => {
    const tag = identityTag('user-123')
    assert.equal(tag, identityTag('user-123'), 'same value → same tag (SET membership works)')
    assert.notEqual(tag, identityTag('user-124'), 'different values → different tags')
    assert.equal(
      tag,
      pepperedIdentifier('redis:v1:user-123'),
      'domain separate from other blind indexes'
    )
    assert.doesNotMatch(tag, /user-123/, 'the raw userId does not appear in the tag')
  })
})

test('identityKey: the key suffix is a tag, not a userId', async () => {
  await withPepper('p-redis', () => {
    const key = identityKey('active_device', 'user-9')
    assert.equal(key, `active_device:${identityTag('user-9')}`)
    assert.doesNotMatch(key, /user-9/, 'a Redis dump cannot map a key to a user')
    assert.notEqual(
      identityKey('active_device', 'user-9'),
      identityKey('rate_limit:chat', 'user-9'),
      'base beda → key beda'
    )
  })
})

test('sealIdentity/openIdentity: round-trip; plaintext is never recognized', async () => {
  await withPepper('p-redis', async () => {
    const sealed = await sealIdentity('user-42')
    assert.equal(await openIdentity(sealed), 'user-42', 'sealed members can be opened (routing)')
    assert.notEqual(sealed, 'user-42', 'members are not plaintext')

    assert.equal(
      await openIdentity('user-plaintext'),
      null,
      'plaintext value → null (not recognized)'
    )
    assert.equal(await openIdentity(null), null)
  })
})

test('openIdentityMembers: opens sealed, drops plaintext & empty', async () => {
  await withPepper('p-redis', async () => {
    const sealedA = await sealIdentity('a')
    const sealedB = await sealIdentity('b')
    const resolved = await openIdentityMembers([sealedA, 'plaintext', sealedB, ''])
    assert.deepEqual(resolved, ['a', 'b'])
  })
})

test('identityMatches: only matches the same sealed value', async () => {
  await withPepper('p-redis', async () => {
    const sealed = await sealIdentity('owner-1')
    assert.equal(await identityMatches(sealed, 'owner-1'), true, 'the sealed value matches')
    assert.equal(await identityMatches('owner-1', 'owner-1'), false, 'plaintext no longer matches')
    assert.equal(await identityMatches(sealed, 'owner-2'), false, 'other users rejected')
    assert.equal(await identityMatches(null, 'owner-1'), false, 'empty → no match')
  })
})

test('sealIdentity is unreadable without the right pepper (attacker A1)', async () => {
  const sealed = await withPepper('pepper-production', () => sealAtRest('victim-user'))
  await withPepper('pepper-attacker', async () => {
    assert.equal(
      await openIdentity(sealed),
      null,
      'without the right pepper, members cannot be mapped'
    )
  })
})

interface RedisWrite {
  op: string
  key: string
  value?: string
  opts?: unknown
}

function makeRecordingCtx(): { ctx: RealtimeContext; writes: RedisWrite[] } {
  const writes: RedisWrite[] = []
  const sets = new Map<string, Set<string>>()

  const ctx = {
    sendToUser: async () => {},
    sendToDevice: async () => {},
    broadcastToUsers: async () => {},
    sendJsonToUser: async () => {},
    checkRateLimit: async () => true,
    isActiveDeviceAllowed: async () => true,
    prisma: new Proxy({}, { get: () => new Proxy({}, { get: () => async () => ({}) }) }),
    redisClient: new Proxy(
      {},
      {
        get: (_t, method: string) => {
          if (method === 'set') {
            return async (key: string, value: string, opts?: unknown) => {
              writes.push({ op: 'set', key, value, opts })
              return 'OK'
            }
          }
          if (method === 'setEx') {
            return async (key: string, ttl: number, value: string) => {
              writes.push({ op: 'setEx', key, value, opts: ttl })
              return 'OK'
            }
          }
          if (method === 'exists') return async () => 0
          if (method === 'get') return async () => null
          if (method === 'del') return async () => 1
          return async () => undefined
        }
      }
    ),
    pubClient: new Proxy(
      {},
      {
        get: (_t, method: string) => {
          if (method === 'sAdd') {
            return async (key: string, member: string) => {
              writes.push({ op: 'sAdd', key, value: member })
              const set = sets.get(key) ?? new Set<string>()
              set.add(member)
              sets.set(key, set)
              return 1
            }
          }
          if (method === 'sMembers') return async (key: string) => [...(sets.get(key) ?? [])]
          if (method === 'expire') {
            return async (key: string, seconds: number) => {
              writes.push({ op: 'expire', key, value: String(seconds) })
              return true
            }
          }
          if (method === 'sRem') return async () => 1
          if (method === 'del') return async () => 1
          return async () => undefined
        }
      }
    )
  } as unknown as RealtimeContext

  return { ctx, writes }
}

test('D14 behaviour: burner join writes SEALED members, the index uses a TAG', async () => {
  await withPepper('p-redis', async () => {
    const { ctx, writes } = makeRecordingCtx()

    await handleKeySync(ctx, 'user-77', 'dev-1', {
      event: 'burner:join',
      msgId: 'b',
      data: { roomId: 'burner_abc' }
    })

    const memberWrites = writes.filter((w) => w.op === 'sAdd' && w.key.startsWith('burner:room:'))
    assert.equal(memberWrites.length, 1, 'one burner join')
    for (const write of memberWrites) {
      assert.notEqual(write.value, 'user-77', 'members must be ciphertext, not userId')
      assert.equal(
        await openIdentity(write.value ?? null),
        'user-77',
        'routing can still map members'
      )
    }

    const indexWrites = writes.filter((w) => w.op === 'sAdd' && w.key.startsWith('room:member:'))
    assert.equal(indexWrites.length, 1, 'per-user index is recorded for disconnect cleanup')
    for (const write of indexWrites) {
      assert.doesNotMatch(write.key, /user-77/, 'the index is keyed by TAG, not userId')
      assert.equal(write.key, `room:member:${identityTag('user-77')}`)
    }
  })
})

test('D14 behaviour: linking_token stores {userId, deviceId} SEALED', async () => {
  await withPepper('p-redis', async () => {
    const { ctx, writes } = makeRecordingCtx()

    await handleKeySync(ctx, 'user-99', 'dev-3', {
      event: 'auth:request_linking_qr',
      msgId: 'q',
      data: {}
    })

    const token = writes.find((w) => w.op === 'setEx' && w.key.startsWith('linking_token:'))
    assert.ok(token, 'token dilahirkan')
    assert.doesNotMatch(token!.key, /user-99/)
    assert.notEqual(token!.opts, undefined, 'uses a TTL')
    assert.doesNotMatch(token!.value ?? '', /user-99/, 'value is not plaintext')
    assert.deepEqual(
      JSON.parse((await openIdentity(token!.value ?? null)) ?? 'null'),
      { userId: 'user-99', deviceId: 'dev-3' },
      'the redeemer can recover the identity from ciphertext'
    )
  })
})

test('D14 static: identity keys use the helper, not a userId template literal', () => {
  const files = [
    '../src/network/redisBridge.ts',
    '../src/network/realtimeHandlers.ts',
    '../src/routes/auth.ts',
    '../src/routes/keys.ts',
    '../src/routes/users.ts',
    '../src/utils/redisResilience.ts'
  ]

  const joined = files.map((f) => read(f)).join('\n')

  assert.doesNotMatch(joined, /active_device:\$\{/, 'active_device uses identityKey')
  assert.doesNotMatch(joined, /cache:keys:[a-z]+:\$\{/, 'cache:keys uses identityKey')
  assert.doesNotMatch(joined, /rate_limit:[^`'"]*\$\{userId\}/, 'rate_limit uses identityKey')

  for (const f of files) {
    const src = read(f)
    if (/active_device/.test(src)) {
      assert.match(src, /identityKey\(/, `${f}: identity key via identityKey`)
    }
    assert.doesNotMatch(src, /sAdd\('online_users', userId\)/, `${f}: online_users uses a tag`)
  }
})

test('D14 static: routes/keys.ts does not shadow the identityKey helper + invalidation uses the helper', () => {
  const keys = read('../src/routes/keys.ts')
  assert.doesNotMatch(
    keys,
    /const\s*\{[^}]*\bidentityKey\s*[,}][^}]*\}\s*=\s*req\.body/,
    'routes/keys.ts: do not bind the name `identityKey` directly from req.body (shadows the helper)'
  )
  assert.match(
    keys,
    /const\s*\{\s*pqIdentityKey\b/,
    'the body uses pqIdentityKey so the identityKey() helper is not shadowed'
  )
  assert.equal(
    (keys.match(/redisClient\.del\(identityKey\(/g) || []).length,
    2,
    'invalidate pre-key cache uses the identityKey() helper (bundle + public)'
  )
})

test('D14 static: disconnect uses the per-user index, not SCAN over the keyspace', () => {
  const bridge = read('../src/network/redisBridge.ts')
  assert.match(bridge, /sealIdentity\(userId\)/, 'cleanup disconnect menyamakan member ter-seal')
  assert.match(bridge, /leaveAllRooms\(/, 'disconnect cleanup uses the per-user index')
  assert.doesNotMatch(
    bridge,
    /SCAN.*burner:room/,
    'disconnect cleanup no longer scans the keyspace'
  )
})
