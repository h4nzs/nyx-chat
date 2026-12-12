// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  deletedAccountExpiry,
  isUsernameTombstoned,
  lockUsername,
  usernameLockKey,
  type DeletedAccountLookup,
} from '../src/utils/deletedAccount.js'

function fakeDb(row: { expiresAt: Date } | null): DeletedAccountLookup {
  return {
    deletedAccount: {
      async findUnique() {
        return row
      },
    },
  }
}

const NOW = new Date('2026-12-09T00:00:00.000Z')

test('an active tombstone rejects registration until it expires', async () => {
  const db = fakeDb({ expiresAt: new Date(NOW.getTime() + 1) })
  assert.equal(await isUsernameTombstoned(db, 'hash', NOW), true)
})

test('a tombstone at its expiry no longer rejects', async () => {
  const db = fakeDb({ expiresAt: NOW })
  assert.equal(await isUsernameTombstoned(db, 'hash', NOW), false)
})

test('no tombstone means the username is free', async () => {
  assert.equal(await isUsernameTombstoned(fakeDb(null), 'hash', NOW), false)
})

test('the default 30-day retention is counted from a single instant', () => {
  assert.equal(
    deletedAccountExpiry(30, NOW).toISOString(),
    '2027-01-08T00:00:00.000Z',
  )
})

test('the lock key is namespaced by the username blind index', () => {
  // Both writers derive the key from the same value, so no table is needed.
  assert.equal(usernameLockKey('abc'), 'nyx:username:abc')
})

test('taking the lock blocks until the transaction ends', async () => {
  const calls: Array<{ sql: string; values: unknown[] }> = []
  const db = {
    async $queryRaw (strings: TemplateStringsArray, ...values: unknown[]) {
      calls.push({ sql: strings.join("?"), values })
      return []
    },
  }

  await lockUsername(db, 'hash')

  assert.equal(calls.length, 1)
  // The blocking variant, unlike the try-lock payloadAck uses, and it is
  // released on commit or rollback by Postgres.
  assert.match(calls[0]!.sql, /pg_advisory_xact_lock\(hashtext\(\?\)\)/)
  assert.deepEqual(calls[0]!.values, ['nyx:username:hash'])
})
