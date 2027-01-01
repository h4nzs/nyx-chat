// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  PIR_DIRTY_REFRESH_CRON,
  loadPirRefreshConfig,
  pirDirtyRefreshCron,
  refreshPirSnapshot,
  refreshPirSnapshotIfDirty
} from '../src/jobs/pirSnapshot.js'
import type { PirConfig } from '../src/pir/config.js'
import {
  PIR_SNAPSHOT_BUILT_KEY,
  PIR_SNAPSHOT_GEN_KEY,
  markPirSnapshotDirty,
  type PirDirtyRedis
} from '../src/pir/dirty.js'
import { loadPirSigningKeyBytes, type PirSigningKey } from '../src/pir/manifest.js'
import type { PirRecordSource } from '../src/pir/snapshot.js'

const KEY_A = loadPirSigningKeyBytes(new Uint8Array(32).fill(1))
const KEY_B = loadPirSigningKeyBytes(new Uint8Array(32).fill(2))

function source(id: string, oprf: string): PirRecordSource {
  return {
    id,
    encryptedProfile: `profile-${id}`,
    isVerified: true,
    hasCompletedOnboarding: true,
    oprfIndex: oprf,
    device: {
      publicKey: Uint8Array.from([1, 2, 3]),
      pqPublicKey: null,
      signingKey: Uint8Array.from([4, 5])
    }
  }
}

function config(overrides: Partial<PirConfig> = {}): PirConfig {
  return {
    servers: [
      { id: 'a', url: 'http://127.0.0.1:9470' },
      { id: 'b', url: 'http://127.0.0.1:9471' }
    ],
    manifestKeys: new Map([
      ['a', KEY_A.publicKey],
      ['b', KEY_B.publicKey]
    ]),
    signingKeys: new Map([
      ['a', '/tmp/pir-a.key'],
      ['b', '/tmp/pir-b.key']
    ]),
    adminToken: 'admin-secret',
    recordBytes: 256,
    shardDir: null,
    ...overrides
  }
}

function signingKeys(keys: { a: PirSigningKey; b: PirSigningKey } = { a: KEY_A, b: KEY_B }) {
  return new Map(Object.entries(keys))
}

function envFor(token = 'secret'): NodeJS.ProcessEnv {
  return {
    PIR_ENABLED: '1',
    PIR_SERVERS: JSON.stringify(config().servers),
    PIR_MANIFEST_KEYS: JSON.stringify({
      a: Buffer.from(KEY_A.publicKey).toString('base64url'),
      b: Buffer.from(KEY_B.publicKey).toString('base64url')
    }),
    PIR_SIGNING_KEYS: JSON.stringify({ a: '/tmp/a.key', b: '/tmp/b.key' }),
    PIR_ADMIN_TOKEN: token,
    PIR_RECORD_BYTES: '256',
    PIR_SHARD_DIR: '/tmp/pir-shards'
  }
}

test('PIR refresh config: off without active PIR, null without an admin token', () => {
  assert.equal(loadPirRefreshConfig({}), null)
  assert.equal(loadPirRefreshConfig({ PIR_ENABLED: '1' }), null)
  assert.equal(loadPirRefreshConfig(envFor('')), null)

  const loaded = loadPirRefreshConfig(envFor())
  assert.ok(loaded)
  assert.deepEqual(
    loaded.servers.map((server) => server.url),
    ['http://127.0.0.1:9470', 'http://127.0.0.1:9471']
  )
  assert.equal(loaded.adminToken, 'secret')
  assert.equal(loaded.recordBytes, 256)
  assert.equal(loaded.shardDir, '/tmp/pir-shards')
})

test('PIR dirty cron: default 3 minutes, overridable, invalid expressions rejected', () => {
  assert.equal(pirDirtyRefreshCron({}), PIR_DIRTY_REFRESH_CRON)
  assert.equal(pirDirtyRefreshCron({ PIR_DIRTY_REFRESH_CRON: '*/5 * * * * *' }), '*/5 * * * * *')
  assert.throws(
    () => pirDirtyRefreshCron({ PIR_DIRTY_REFRESH_CRON: 'not-a-cron' }),
    /invalid PIR_DIRTY_REFRESH_CRON/
  )
})

test('PIR refresh: build per server, write files, then hot-swap both sidecars', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'nyx-pir-refresh-'))
  try {
    const requests: { url: string; body: Record<string, unknown> }[] = []
    const fetchImpl: typeof fetch = async (input, init) => {
      requests.push({
        url: String(input),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>
      })
      return new Response('{"status":"ok"}', { status: 200 })
    }
    const serverADir = path.join(dir, 'a')
    await mkdir(serverADir, { recursive: true })
    await writeFile(path.join(serverADir, 'shard-1.bin'), 'stale')
    await writeFile(path.join(serverADir, 'shard-1.json'), '{}')

    const result = await refreshPirSnapshot(config({ shardDir: dir }), {
      collect: async () => [source('u1', 'a'.repeat(64)), source('u2', 'b'.repeat(64))],
      fetchImpl,
      now: () => 123456789,
      signingKeys: signingKeys()
    })

    assert.deepEqual(result, { epoch: 123456789, entries: 2, shards: 1, persisted: true })
    assert.deepEqual(
      requests.map((request) => request.url),
      ['http://127.0.0.1:9470/admin/rebuild', 'http://127.0.0.1:9471/admin/rebuild']
    )

    const [a, b] = requests as [
      { body: { manifest: Record<string, unknown>; signature: string; slots: string } },
      { body: { manifest: Record<string, unknown>; signature: string; slots: string } }
    ]
    assert.equal(a.body.manifest.operator, 'a')
    assert.equal(b.body.manifest.operator, 'b')
    assert.equal(a.body.manifest.dbRoot, b.body.manifest.dbRoot)
    assert.equal(a.body.manifest.slotCount, 4096)
    assert.notEqual(a.body.signature, b.body.signature)
    assert.equal(
      Buffer.from(a.body.slots, 'base64url').length,
      4096 * 256,
      'the binary slots must be slotCount*recordBytes'
    )

    for (const role of ['a', 'b']) {
      const bin = path.join(dir, role, 'shard-0.bin')
      const json = path.join(dir, role, 'shard-0.json')
      assert.equal((await stat(bin)).size, 4096 * 256)
      const stored = JSON.parse(await readFile(json, 'utf8')) as {
        manifest: { operator: string; epoch: number }
        signature: string
      }
      assert.equal(stored.manifest.operator, role)
      assert.equal(stored.manifest.epoch, 123456789)
      assert.ok(stored.signature.length > 0)
    }
    assert.deepEqual((await readdir(serverADir)).sort(), ['shard-0.bin', 'shard-0.json'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('PIR refresh: rebuild without an admin token rejected before touching sidecars', async () => {
  await assert.rejects(
    refreshPirSnapshot(config({ adminToken: null }), {
      collect: async () => [source('u1', 'a'.repeat(64))],
      fetchImpl: async () => {
        throw new Error('must not be called')
      },
      signingKeys: signingKeys()
    }),
    /PIR_ADMIN_TOKEN/
  )
})

class FakeRedis implements PirDirtyRedis {
  store = new Map<string, string>()
  failOnGet = false

  async incr(key: string): Promise<number> {
    const next = Number(this.store.get(key) ?? '0') + 1
    this.store.set(key, String(next))
    return next
  }

  async get(key: string): Promise<string | null> {
    if (this.failOnGet) throw new Error('redis down')
    return this.store.get(key) ?? null
  }

  async set(key: string, value: string): Promise<unknown> {
    this.store.set(key, value)
    return 'OK'
  }
}

test('PIR dirty: the marker is only active when PIR is on and never throws', async () => {
  const redis = new FakeRedis()
  assert.equal(await markPirSnapshotDirty('register', { redis, env: { PIR_ENABLED: '0' } }), false)
  assert.equal(redis.store.get(PIR_SNAPSHOT_GEN_KEY), undefined, 'feature off = zero Redis writes')
  const defaultRedis = new FakeRedis()
  assert.equal(
    await markPirSnapshotDirty('register', { redis: defaultRedis, env: {} }),
    true,
    'default on'
  )

  assert.equal(await markPirSnapshotDirty('register', { redis, env: {} }), true)
  assert.equal(await markPirSnapshotDirty('profile', { redis, env: { PIR_ENABLED: '1' } }), true)
  assert.equal(redis.store.get(PIR_SNAPSHOT_GEN_KEY), '2', 'generation rises per change')

  const broken = new FakeRedis()
  broken.incr = async () => {
    throw new Error('redis down')
  }
  assert.equal(
    await markPirSnapshotDirty('register', { redis: broken, env: { PIR_ENABLED: '1' } }),
    false
  )
})

test('PIR rebuild interval: clean without changes, one rebuild when the generation rises', async () => {
  const redis = new FakeRedis()
  let builds = 0
  const deps = {
    redis,
    fetchImpl: async () => {
      builds += 1
      return new Response('{"status":"ok"}', { status: 200 })
    },
    collect: async () => [source('u1', 'a'.repeat(64))],
    now: () => 100,
    signingKeys: signingKeys()
  }

  assert.equal((await refreshPirSnapshotIfDirty(config(), deps)).status, 'clean')
  assert.equal(builds, 0)

  await markPirSnapshotDirty('register', { redis, env: { PIR_ENABLED: '1' } })
  const first = await refreshPirSnapshotIfDirty(config(), deps)
  assert.equal(first.status, 'rebuilt')
  assert.equal(first.entries, 1)
  assert.equal(builds, 2, 'one rebuild = one request per server')
  assert.equal(redis.store.get(PIR_SNAPSHOT_BUILT_KEY), '1')

  assert.equal((await refreshPirSnapshotIfDirty(config(), deps)).status, 'clean')
  assert.equal(builds, 2)
})

test('PIR rebuild interval: changes while a rebuild runs are not lost', async () => {
  const redis = new FakeRedis()
  let builds = 0
  const deps = {
    redis,
    fetchImpl: async () => {
      builds += 1
      return new Response('{"status":"ok"}', { status: 200 })
    },
    collect: async () => {
      await markPirSnapshotDirty('register', { redis, env: { PIR_ENABLED: '1' } })
      return [source('u1', 'a'.repeat(64))]
    },
    now: () => 100,
    signingKeys: signingKeys()
  }

  await markPirSnapshotDirty('register', { redis, env: { PIR_ENABLED: '1' } })
  assert.equal((await refreshPirSnapshotIfDirty(config(), deps)).status, 'rebuilt')
  assert.equal(redis.store.get(PIR_SNAPSHOT_BUILT_KEY), '1')
  assert.equal(redis.store.get(PIR_SNAPSHOT_GEN_KEY), '2')

  assert.equal((await refreshPirSnapshotIfDirty(config(), deps)).status, 'rebuilt')
  assert.equal(redis.store.get(PIR_SNAPSHOT_BUILT_KEY), '2')
  assert.equal(builds, 4)
})

test('PIR rebuild interval: Redis unreadable = skip, not a blind rebuild', async () => {
  const redis = new FakeRedis()
  redis.failOnGet = true
  let builds = 0
  const result = await refreshPirSnapshotIfDirty(config(), {
    redis,
    fetchImpl: async () => {
      builds += 1
      return new Response('ok', { status: 200 })
    },
    collect: async () => [source('u1', 'a'.repeat(64))],
    signingKeys: signingKeys()
  })
  assert.equal(result.status, 'unknown')
  assert.equal(builds, 0)
})

test('PIR refresh: dbRoot mismatch cancels before any sidecar receives a shard', async () => {
  const first = [source('u1', 'a'.repeat(64))]
  const second = [source('u1', 'b'.repeat(64))]
  let iteration = 0
  const flip = {
    [Symbol.iterator]: () => (iteration++ === 0 ? first : second)[Symbol.iterator]()
  } as unknown as PirRecordSource[]
  const calls: string[] = []
  await assert.rejects(
    refreshPirSnapshot(config(), {
      collect: async () => flip,
      fetchImpl: async (input) => {
        calls.push(String(input))
        return new Response('{"status":"ok"}', { status: 200 })
      },
      signingKeys: signingKeys()
    }),
    /dbRoot differs/
  )
  assert.deepEqual(calls, [], 'neither sidecar may receive a shard when the roots differ')
})

test('PIR refresh: sidecar rejects rebuild = job fails visibly', async () => {
  await assert.rejects(
    refreshPirSnapshot(config(), {
      collect: async () => [source('u1', 'c'.repeat(64))],
      fetchImpl: async () => new Response('{"error":"PIR_EPOCH_STALE"}', { status: 409 }),
      now: () => 7,
      signingKeys: signingKeys()
    }),
    /rejected shard 0 HTTP 409/
  )
})
