// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  consumePushChallenge,
  createPushChallenge,
  pushChallengeKey,
  PUSH_CHALLENGE_BYTES,
  PUSH_CHALLENGE_TTL_SECONDS,
  type PushChallengeStore
} from '../src/utils/pushChallenge.js'

function makeStore(): { store: PushChallengeStore; values: Map<string, string>; ttls: number[] } {
  const values = new Map<string, string>()
  const ttls: number[] = []
  return {
    values,
    ttls,
    store: {
      async set(key, value, options) {
        values.set(key, value)
        ttls.push(options.EX)
      },
      async eval(_script, { keys, arguments: args }) {
        const key = keys[0]!
        if (values.get(key) === args[0]) {
          values.delete(key)
          return 1
        }
        return 0
      }
    }
  }
}

const BINDING = { deviceId: 'device-1', endpointSealed: 'ENC2:p1:sealed-endpoint' }

test('challenge is 32 random bytes stored with a 5 minute TTL', async () => {
  const { store, values, ttls } = makeStore()
  const challenge = await createPushChallenge(store, BINDING)

  assert.match(challenge ?? '', /^[0-9a-f]{64}$/, 'hex challenge of 32 bytes')
  assert.equal(PUSH_CHALLENGE_BYTES, 32)
  assert.equal(PUSH_CHALLENGE_TTL_SECONDS, 300)
  assert.deepEqual(ttls, [300])
  assert.equal(values.get(pushChallengeKey(BINDING.deviceId, BINDING.endpointSealed)), challenge)
})

test('the Redis key carries neither the endpoint nor the raw device id', () => {
  const key = pushChallengeKey('device-secret-id', 'ENC2:p1:endpoint-secret')
  assert.doesNotMatch(key, /device-secret-id|endpoint-secret|ENC2/)
  assert.match(key, /^push:challenge:[0-9a-f]{64}$/)
})

test('a wrong challenge never verifies and keeps the pending key', async () => {
  const { store, values } = makeStore()
  const challenge = await createPushChallenge(store, BINDING)

  const wrong = challenge === 'a'.repeat(64) ? 'b'.repeat(64) : 'a'.repeat(64)
  assert.equal(await consumePushChallenge(store, { ...BINDING, challenge: wrong }), false)
  assert.equal(values.size, 1, 'a failed attempt does not burn the challenge')
  assert.equal(
    await consumePushChallenge(store, {
      ...BINDING,
      deviceId: 'device-2',
      challenge: challenge ?? ''
    }),
    false
  )
})

test('a match burns the challenge, so a replay is rejected', async () => {
  const { store, values } = makeStore()
  const challenge = await createPushChallenge(store, BINDING)

  assert.equal(await consumePushChallenge(store, { ...BINDING, challenge: challenge ?? '' }), true)
  assert.equal(values.size, 0, 'the key is deleted on success')
  assert.equal(await consumePushChallenge(store, { ...BINDING, challenge: challenge ?? '' }), false)
})

test('a concurrent replay consumes the challenge only once', async () => {
  const { store } = makeStore()
  const challenge = await createPushChallenge(store, BINDING)

  const results = await Promise.all([
    consumePushChallenge(store, { ...BINDING, challenge: challenge ?? '' }),
    consumePushChallenge(store, { ...BINDING, challenge: challenge ?? '' })
  ])
  assert.equal(results.filter(Boolean).length, 1, 'one challenge = one verification')
})

test('without a challenge in Redis nothing verifies', async () => {
  const { store } = makeStore()
  assert.equal(await consumePushChallenge(store, { ...BINDING, challenge: 'a'.repeat(64) }), false)
})

test('a Redis failure fails closed on both sides', async () => {
  const failing: PushChallengeStore = {
    async set() {
      throw new Error('redis down')
    },
    async eval() {
      throw new Error('redis down')
    }
  }

  assert.equal(await createPushChallenge(failing, BINDING), null)
  assert.equal(
    await consumePushChallenge(failing, { ...BINDING, challenge: 'a'.repeat(64) }),
    false
  )
})
