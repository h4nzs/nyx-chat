// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  deletedAccountExpiry,
  isUsernameTombstoned,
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

test('tombstone aktif menolak pendaftaran sampai expiresAt', async () => {
  const db = fakeDb({ expiresAt: new Date(NOW.getTime() + 1) })
  assert.equal(await isUsernameTombstoned(db, 'hash', NOW), true)
})

test('tombstone tepat kedaluwarsa tidak lagi menolak', async () => {
  const db = fakeDb({ expiresAt: NOW })
  assert.equal(await isUsernameTombstoned(db, 'hash', NOW), false)
})

test('tidak ada tombstone = username bebas', async () => {
  assert.equal(await isUsernameTombstoned(fakeDb(null), 'hash', NOW), false)
})

test('retensi default 30 hari dihitung dari satu waktu', () => {
  assert.equal(
    deletedAccountExpiry(30, NOW).toISOString(),
    '2027-01-08T00:00:00.000Z',
  )
})
