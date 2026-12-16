// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import {
  claimUpstreamFrame,
  releaseUpstreamOwner,
  startUpstreamLiveness,
  stopUpstreamLiveness,
  upstreamOwnerKey,
  UPSTREAM_OWNER_TTL_MS,
  type OwnershipRedis
} from '../src/network/upstreamOwnership.js'
import { clearAtRestSecretCacheForTests } from '../src/utils/atRestSecrets.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (p: string) => readFileSync(path.join(here, p), 'utf8')

process.env.NYX_AT_REST_PEPPER = 'p-upstream-owner'
clearAtRestSecretCacheForTests()

const ALIVE_PREFIX = 'upstream_worker:'

interface OwnerEntry {
  owner: string
  expiresAt: number
}

function fakeRedis() {
  const owners = new Map<string, OwnerEntry>()
  const alive = new Map<string, number>()
  const state = { now: 1_000_000, fail: false }

  const redis = {
    eval: async (script: string, options: { keys: string[]; arguments: string[] }) => {
      if (state.fail) throw new Error('redis down')
      const [key] = options.keys
      const [workerId, ttl, alivePrefix, heartbeatTtl] = options.arguments

      if (script.includes("redis.call('DEL'")) {
        const current = owners.get(key)
        if (current && current.expiresAt > state.now && current.owner === workerId) {
          owners.delete(key)
          return 1
        }
        return 0
      }

      const current = owners.get(key)
      if (current && current.expiresAt > state.now && current.owner !== workerId) {
        const beat = alive.get(`${alivePrefix}${current.owner}`)
        if (beat !== undefined && beat > state.now) return 0
      }
      owners.set(key, { owner: workerId, expiresAt: state.now + Number(ttl) })
      alive.set(`${alivePrefix}${workerId}`, state.now + Number(heartbeatTtl))
      return 1
    },
    set: async (key: string, _value: string, options: { PX: number }) => {
      if (state.fail) throw new Error('redis down')
      alive.set(key, state.now + options.PX)
      return 'OK'
    },
    del: async (key: string) => (alive.delete(key) ? 1 : 0)
  }

  return { redis: redis as unknown as OwnershipRedis, state, alive, owners }
}

test('frame claim: two workers cannot both win', async () => {
  const { redis } = fakeRedis()
  const results = await Promise.all([
    claimUpstreamFrame(redis, 'device-1', 'worker-a'),
    claimUpstreamFrame(redis, 'device-1', 'worker-b'),
    claimUpstreamFrame(redis, 'device-1', 'worker-c')
  ])
  assert.equal(results.filter(Boolean).length, 1, 'exactly one worker processes the frame')
})

test('frame claim: the owner extends its claim without rejection', async () => {
  const { redis } = fakeRedis()
  assert.equal(await claimUpstreamFrame(redis, 'device-1', 'worker-a'), true)
  assert.equal(await claimUpstreamFrame(redis, 'device-1', 'worker-a'), true)
  assert.equal(await claimUpstreamFrame(redis, 'device-1', 'worker-a'), true)
})

test('frame claim: a live owner rejects other workers, a dead owner can be taken over', async () => {
  const { redis, state, alive } = fakeRedis()
  assert.equal(await claimUpstreamFrame(redis, 'device-1', 'worker-a'), true)

  alive.set(`${ALIVE_PREFIX}worker-a`, state.now + 6_000)
  assert.equal(await claimUpstreamFrame(redis, 'device-1', 'worker-b'), false)

  alive.delete(`${ALIVE_PREFIX}worker-a`)
  assert.equal(await claimUpstreamFrame(redis, 'device-1', 'worker-b'), true)
  assert.equal(await claimUpstreamFrame(redis, 'device-1', 'worker-a'), false)
})

test('frame claim: different devices do not lock each other', async () => {
  const { redis } = fakeRedis()
  assert.equal(await claimUpstreamFrame(redis, 'device-1', 'worker-a'), true)
  assert.equal(await claimUpstreamFrame(redis, 'device-2', 'worker-b'), true)
})

test('release claim: only the owner may release', async () => {
  const { redis } = fakeRedis()
  await claimUpstreamFrame(redis, 'device-1', 'worker-a')

  await releaseUpstreamOwner(redis, 'device-1', 'worker-b')
  assert.equal(
    await claimUpstreamFrame(redis, 'device-1', 'worker-b'),
    false,
    'another worker cannot take it'
  )

  await releaseUpstreamOwner(redis, 'device-1', 'worker-a')
  assert.equal(
    await claimUpstreamFrame(redis, 'device-1', 'worker-b'),
    true,
    'after release, anyone may take it'
  )
})

test('frame claim: Redis error → fail-open (the frame is still processed)', async () => {
  const { redis, state } = fakeRedis()
  state.fail = true
  assert.equal(await claimUpstreamFrame(redis, 'device-1', 'worker-a'), true)
  await releaseUpstreamOwner(redis, 'device-1', 'worker-a')
})

test('claim keys do not contain a raw deviceId', () => {
  const key = upstreamOwnerKey('device-abcdef')
  assert.ok(key.startsWith('upstream_owner:'))
  assert.equal(key.includes('device-abcdef'), false, 'a Redis dump must not map devices')
  assert.equal(key.split(':')[1].length, 64, 'sufiks = tag HMAC')
})

test('worker heartbeat: written with a TTL and deleted on shutdown', async () => {
  const { redis, alive } = fakeRedis()
  startUpstreamLiveness(redis, 'worker-a')
  assert.ok(alive.has(`${ALIVE_PREFIX}worker-a`), 'liveness is written at start')

  await stopUpstreamLiveness(redis, 'worker-a')
  assert.equal(
    alive.has(`${ALIVE_PREFIX}worker-a`),
    false,
    'shutdown releases liveness immediately'
  )
})

test('wiring: redisBridge claims the frame before the handler, releases it on DISCONNECT', () => {
  const bridge = read('../src/network/redisBridge.ts')

  const claim = bridge.indexOf('claimUpstreamFrame(redisClient')
  const handle = bridge.indexOf('handleUpstreamMessage(data.user_id')
  assert.ok(claim > 0, 'redisBridge must claim frames per device')
  assert.ok(handle > claim, 'the claim must come BEFORE DB work in the handler')

  assert.match(
    bridge,
    /startUpstreamLiveness\(redisClient\)/,
    'the worker heartbeat must be active before subscribing'
  )
  assert.match(bridge, /handleDisconnect\(userId, deviceId\)/, 'DISCONNECT must carry deviceId')
  assert.match(
    bridge,
    /releaseUpstreamOwner\(redisClient, deviceId\)/,
    'the claim is released on DISCONNECT'
  )
  assert.match(
    bridge,
    /result: 'skipped'/,
    'frames skipped by another worker must be visible in metrics'
  )

  const index = read('../src/index.ts')
  assert.match(index, /stopUpstreamLiveness\(redisClient\)/, 'graceful shutdown releases liveness')

  const deploy = read('../../.github/workflows/deploy.yml')
  assert.match(deploy, /pm2 start/, 'deploy runs the API via pm2')
  assert.match(
    deploy,
    /-i max/,
    'the API stays multi-worker; fan-out is prevented by frame claims, not process count'
  )
})

test('claim TTL + heartbeat: heartbeat is much shorter than the claim TTL', () => {
  assert.equal(UPSTREAM_OWNER_TTL_MS, 30_000)
  const source = read('../src/network/upstreamOwnership.ts')
  assert.match(
    source,
    /WORKER_ALIVE_TTL_MS = 6_000/,
    'a 6s heartbeat limits the window a frame is held on crash'
  )
})
