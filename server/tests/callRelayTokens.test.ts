// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  CALL_RELAY_TOKEN_TTL_SECONDS,
  buildCallRelayEnvelope,
  callRelayTokenKey,
  callRelayUserKey,
  currentCallRelayToken,
  ensureCallRelayToken,
  isCallRelayToken,
  knownCallPeerIds,
  newCallRelayToken,
  relayCallSignal,
  resolveCallRelayToken
} from '../src/utils/callRelayTokens.js'
import { tagCandidates } from '../src/utils/routingIdentity.js'

class FakeRedis {
  store = new Map<string, string>()
  ttls = new Map<string, number>()
  writes = 0

  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null
  }

  async setEx(key: string, seconds: number, value: string): Promise<'OK'> {
    this.writes++
    this.store.set(key, value)
    this.ttls.set(key, seconds)
    return 'OK'
  }
}

const USER = 'user-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const PEER = 'user-11111111-2222-3333-4444-555555555555'

test('token shape: 32 base64url characters, and userId is NOT a token', () => {
  const token = newCallRelayToken()
  assert.equal(token.length, 32)
  assert.ok(isCallRelayToken(token))

  assert.equal(isCallRelayToken(USER), false)
  assert.equal(isCallRelayToken(token.slice(0, 31)), false)
  assert.equal(isCallRelayToken(`${token}a`), false)
  assert.equal(isCallRelayToken('+'.repeat(32)), false)
  assert.equal(isCallRelayToken(`${token.slice(0, 31)}=`), false)
  assert.equal(isCallRelayToken(undefined), false)
  assert.equal(isCallRelayToken(123), false)

  assert.notEqual(newCallRelayToken(), newCallRelayToken())
})

test('Redis map: key uses the tag, value is sealed (no raw userId)', async () => {
  const redis = new FakeRedis()
  const token = await ensureCallRelayToken(redis, { userId: USER, deviceId: 'dev-1' })

  assert.ok(!callRelayUserKey(USER).includes(USER), 'the reverse-map key must not contain userId')
  assert.equal(callRelayUserKey(USER), callRelayUserKey(USER))

  const record = redis.store.get(callRelayTokenKey(token))
  assert.ok(record, 'the token record must exist')
  assert.ok(!record!.includes(USER), 'the record must not contain a raw userId')
  assert.ok(record!.includes('dev-1'), 'deviceId is still used for device routing')
})

test('issue → resolve: userId + deviceId recover, TTL set on both keys', async () => {
  const redis = new FakeRedis()
  const token = await ensureCallRelayToken(redis, { userId: USER, deviceId: 'dev-7' })

  assert.deepEqual(await resolveCallRelayToken(redis, token), { userId: USER, deviceId: 'dev-7' })
  assert.equal(redis.ttls.get(callRelayTokenKey(token)), CALL_RELAY_TOKEN_TTL_SECONDS)
  assert.equal(redis.ttls.get(callRelayUserKey(USER)), CALL_RELAY_TOKEN_TTL_SECONDS)
  assert.equal(await currentCallRelayToken(redis, USER), token)
})

test("empty deviceId → null (relays to all of the user's devices)", async () => {
  const redis = new FakeRedis()
  const token = await ensureCallRelayToken(redis, { userId: USER, deviceId: null })
  assert.deepEqual(await resolveCallRelayToken(redis, token), { userId: USER, deviceId: null })
})

test('ensure is idempotent: the active token is reused, no new one is issued', async () => {
  const redis = new FakeRedis()
  const first = await ensureCallRelayToken(redis, { userId: USER, deviceId: 'dev-1' })
  const writesAfterFirst = redis.writes
  const second = await ensureCallRelayToken(redis, { userId: USER, deviceId: 'dev-2' })

  assert.equal(second, first)
  assert.equal(redis.writes, writesAfterFirst, 'ensure must not write to Redis again')
  assert.deepEqual(await resolveCallRelayToken(redis, first), { userId: USER, deviceId: 'dev-1' })
})

test('resolve rejects: unknown token, wrong shape, corrupt record', async () => {
  const redis = new FakeRedis()

  assert.equal(await resolveCallRelayToken(redis, 'a'.repeat(32)), null)
  assert.equal(await resolveCallRelayToken(redis, USER), null)
  assert.equal(await resolveCallRelayToken(redis, null), null)

  const token = newCallRelayToken()
  await redis.setEx(callRelayTokenKey(token), 60, 'not-json')
  assert.equal(await resolveCallRelayToken(redis, token), null)

  const token2 = newCallRelayToken()
  await redis.setEx(
    callRelayTokenKey(token2),
    60,
    JSON.stringify({ identity: 'not-ciphertext', deviceId: null })
  )
  assert.equal(await resolveCallRelayToken(redis, token2), null)
})

test('relay fail-closed: an unknown token sends nothing and issues no token', async () => {
  const redis = new FakeRedis()
  const decision = await relayCallSignal(redis, {
    fromUserId: USER,
    fromDeviceId: 'dev-1',
    payload: { to: 'x'.repeat(32), type: 'offer', payload: 'enc' }
  })

  assert.equal(decision, null)
  assert.equal(redis.writes, 0, 'no sender token is issued when the target token is wrong')

  const legacy = await relayCallSignal(redis, {
    fromUserId: USER,
    fromDeviceId: 'dev-1',
    payload: { to: PEER, type: 'offer', payload: 'enc' }
  })
  assert.equal(legacy, null)
  assert.equal(redis.writes, 0)
})

test("relay succeeds: the peer only sees a token, never anyone's userId", async () => {
  const redis = new FakeRedis()
  const peerToken = await ensureCallRelayToken(redis, { userId: PEER, deviceId: 'peer-dev' })

  const decision = await relayCallSignal(redis, {
    fromUserId: USER,
    fromDeviceId: 'dev-1',
    payload: { to: peerToken, type: 'offer', payload: 'ciphertext-blob' }
  })

  assert.ok(decision)
  assert.deepEqual(decision!.target, { userId: PEER, deviceId: 'peer-dev' })
  assert.equal(decision!.envelope.type, 'offer')
  assert.equal(decision!.envelope.payload, 'ciphertext-blob')

  assert.ok(isCallRelayToken(decision!.envelope.from))
  assert.notEqual(decision!.envelope.from, peerToken)
  const serialized = JSON.stringify(decision!.envelope)
  assert.ok(!serialized.includes(USER))
  assert.ok(!serialized.includes(PEER))

  const writesAfterFirst = redis.writes
  const second = await relayCallSignal(redis, {
    fromUserId: USER,
    fromDeviceId: 'dev-1',
    payload: { to: peerToken, type: 'ice-candidate', payload: 'candidate' }
  })
  assert.equal(second?.envelope.from, decision!.envelope.from)
  assert.equal(redis.writes, writesAfterFirst)
  assert.equal(await currentCallRelayToken(redis, USER), decision!.envelope.from)
})

test('knownCallPeerIds: only known users who share a conversation get a relay address', async () => {
  process.env.NYX_AT_REST_PEPPER ??= 'call-relay-test-pepper'
  const STRANGER = 'user-99999999-8888-7777-6666-555555555555'
  const peerTag = (await tagCandidates(PEER))[0]!
  const seen: unknown[] = []
  const db = {
    user: {
      async findMany(args: unknown) {
        seen.push(args)
        const ids = (args as { where: { id: { in: string[] } } }).where.id.in
        return ids.filter((id) => id === PEER || id === STRANGER).map((id) => ({ id }))
      }
    },
    userHiddenConversation: {
      async findMany(args: unknown) {
        const where = (args as { where: { conversationId?: { in: string[] } } }).where
        if (where.conversationId) {
          return where.conversationId.in.includes('conv-1') ? [{ userId: peerTag }] : []
        }
        return [{ conversationId: 'conv-1' }]
      }
    }
  }

  assert.deepEqual(await knownCallPeerIds(db, USER, [PEER, STRANGER, 'ghost-user-id']), [PEER])
  assert.equal(seen.length, 1, 'all ids are validated in ONE query, not per id')
  assert.deepEqual((seen[0] as { where: { id: { in: string[] } } }).where.id.in, [
    PEER,
    STRANGER,
    'ghost-user-id'
  ])

  // Empty input must not touch the database at all.
  seen.length = 0
  assert.deepEqual(await knownCallPeerIds(db, USER, []), [])
  assert.equal(seen.length, 0)
})

test('buildCallRelayEnvelope: output shape locked (from/type/payload only)', () => {
  const token = newCallRelayToken()
  const envelope = buildCallRelayEnvelope(token, { type: 'answer', payload: 'enc' })
  assert.deepEqual(Object.keys(envelope).sort(), ['from', 'payload', 'type'])
  assert.equal(envelope.from, token)
})
