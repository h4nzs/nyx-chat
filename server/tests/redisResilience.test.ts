// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import {
  createCheckRateLimit,
  invalidateActiveDeviceCache,
  RATE_LIMIT_LUA,
  DEVICE_CACHE_INVALIDATE_CHANNEL,
  type EvalLikeClient,
  type PublishLikeClient
} from '../src/utils/redisResilience.js'
import { identityTag } from '../src/utils/redisIdentity.js'

describe('checkRateLimit (fail-open when Redis has problems)', () => {
  test('allows while the count <= limit', async () => {
    let n = 0
    const client: EvalLikeClient = {
      eval: async () => ++n
    }
    const check = createCheckRateLimit(client)
    assert.equal(await check('u1', 'chat_message', 3, 60), true)
    assert.equal(await check('u1', 'chat_message', 3, 60), true)
    assert.equal(await check('u1', 'chat_message', 3, 60), true)
    assert.equal(await check('u1', 'chat_message', 3, 60), false)
  })

  test('Redis down (eval throws) → FAIL-OPEN, does not throw', async () => {
    const client: EvalLikeClient = {
      eval: async () => {
        throw new Error('Connection is closed')
      }
    }
    const check = createCheckRateLimit(client)
    await assert.doesNotReject(() => check('u2', 'chat_message', 1, 60))
    assert.equal(await check('u2', 'chat_message', 1, 60), true)
  })

  test('unreasonable reply (NaN / negative) → fail-open', async () => {
    const check = createCheckRateLimit({ eval: async () => 'not-a-number' } as EvalLikeClient)
    assert.equal(await check('u3', 'x', 1, 60), true)
    const checkNeg = createCheckRateLimit({ eval: async () => -5 } as EvalLikeClient)
    assert.equal(await checkNeg('u3', 'x', 1, 60), true)
  })

  test('eval arguments: key + window sent correctly', async () => {
    let captured: { keys: string[]; arguments: string[] } | null = null
    const client: EvalLikeClient = {
      eval: async (_script, opts) => {
        captured = opts
        return 1
      }
    }
    await createCheckRateLimit(client)('u4', 'presence_update', 30, 45)
    assert.ok(captured)
    assert.deepEqual(captured!.keys, [`rate_limit:socket:${identityTag('u4')}:presence_update`])
    assert.ok(
      !captured!.keys[0]!.includes('u4'),
      'D14 regression: the raw userId appears in the Redis key name'
    )
    assert.deepEqual(captured!.arguments, ['45'])
  })

  test('the Lua script KEEPS the atomic INCR+EXPIRE pattern (AGENTS regression)', () => {
    assert.match(RATE_LIMIT_LUA, /redis\.call\('INCR'/)
    assert.match(RATE_LIMIT_LUA, /redis\.call\('EXPIRE'/)
    const expirePos = RATE_LIMIT_LUA.indexOf("redis.call('EXPIRE'")
    const incrIf = RATE_LIMIT_LUA.indexOf('if current == 1 then')
    const endifPos = RATE_LIMIT_LUA.indexOf('end', incrIf)
    assert.ok(expirePos > incrIf && expirePos < endifPos, 'EXPIRE must be inside if current == 1')
  })
})

describe('invalidateActiveDeviceCache (best-effort)', () => {
  test('publishes JSON {userId} to the dedicated channel', async () => {
    const calls: Array<{ channel: string; message: string }> = []
    const publisher: PublishLikeClient = {
      publish: async (channel, message) => {
        calls.push({ channel, message })
      }
    }
    await invalidateActiveDeviceCache('user-9', publisher)
    assert.equal(calls.length, 1)
    assert.equal(calls[0]!.channel, DEVICE_CACHE_INVALIDATE_CHANNEL)
    assert.deepEqual(JSON.parse(calls[0]!.message), { userId: 'user-9' })
  })

  test('publish fails → does not throw (best-effort)', async () => {
    const publisher: PublishLikeClient = {
      publish: async () => {
        throw new Error('Redis down')
      }
    }
    await assert.doesNotReject(() => invalidateActiveDeviceCache('user-9', publisher))
  })
})
