// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runWithJobLock, type JobLockRedis } from '../src/utils/jobLock.js'

function fakeRedis() {
  const store = new Map<string, string>()
  const released: string[] = []
  const redis: JobLockRedis = {
    async set(key, value, options) {
      assert.equal(typeof options, 'object', 'SET must use an options object')
      assert.equal(options.NX, true, 'NX required: two workers must not run the same job')
      assert.ok(
        Number.isInteger(options.EX) && options.EX > 0,
        'EX required: a dead key is held forever'
      )
      if (store.has(key)) return null
      store.set(key, value)
      return 'OK'
    },
    async eval(script, { keys, arguments: args }) {
      assert.match(script, /redis\.call\('get'/, 'release must be compare-and-delete')
      const key = keys[0]!
      const token = args[0]!
      if (store.get(key) !== token) return 0
      store.delete(key)
      released.push(key)
      return 1
    }
  }
  return { redis, store, released }
}

test('job lock: the first worker runs, the second is skipped', async () => {
  const { redis } = fakeRedis()
  let runs = 0

  const first = await runWithJobLock(
    'message-sweeper',
    120,
    async () => {
      runs += 1
    },
    { redis, log: () => {} }
  )
  assert.equal(first, 'ran')

  const held = fakeRedis()
  await held.redis.set('job:message-sweeper', 'token-lain', { NX: true, EX: 120 })
  const second = await runWithJobLock(
    'message-sweeper',
    120,
    async () => {
      runs += 1
    },
    { redis: held.redis, log: () => {} }
  )
  assert.equal(second, 'busy', 'another worker must be busy, not run the job')
  assert.equal(runs, 1, 'the job runs only once')
})

test('job lock: the lock is released when done so the next run can start', async () => {
  const { redis, store, released } = fakeRedis()

  assert.equal(await runWithJobLock('system-sweeper', 3600, async () => {}, { redis }), 'ran')
  assert.equal(store.size, 0, 'the lock is not left behind after the job ends')
  assert.deepEqual(released, ['job:system-sweeper'])

  assert.equal(await runWithJobLock('system-sweeper', 3600, async () => {}, { redis }), 'ran')
})

test("job lock: release does not delete another worker's lock", async () => {
  const { redis, store } = fakeRedis()
  store.set('job:kt-snapshot', 'token-worker-lain')

  const outcome = await runWithJobLock(
    'kt-snapshot',
    3600,
    async () => {
      assert.fail('the job must not run without a lock')
    },
    { redis }
  )
  assert.equal(outcome, 'busy')
  assert.equal(store.get('job:kt-snapshot'), 'token-worker-lain')
})

test('job lock: Redis unavailable = job skipped (fail-closed), not run by every worker', async () => {
  const logs: string[] = []
  const redis: JobLockRedis = {
    async set() {
      throw new Error('redis down')
    },
    async eval() {
      return 0
    }
  }

  const outcome = await runWithJobLock(
    'pir-snapshot',
    7200,
    async () => {
      assert.fail('the job must not run when the lock cannot be acquired')
    },
    { redis, log: (message) => logs.push(message) }
  )

  assert.equal(outcome, 'unavailable')
  assert.match(logs[0]!, /skipped.*redis down/)
})

test('job lock: the lock is still released when the job throws', async () => {
  const { redis, store } = fakeRedis()

  await assert.rejects(
    () =>
      runWithJobLock(
        'message-sweeper',
        120,
        async () => {
          throw new Error('job failed')
        },
        { redis }
      ),
    /job failed/
  )
  assert.equal(store.size, 0, 'a job failure must not hold the lock until the TTL')
})
