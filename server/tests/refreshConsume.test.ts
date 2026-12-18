// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { consumeRefreshToken, type RefreshConsumeDb } from '../src/utils/refreshConsume.js'

function makeConsumeDb(): { db: RefreshConsumeDb; created: string[] } {
  const rows = new Map<string, { revokedAt: Date | null }>([['old-jti', { revokedAt: null }]])
  const created: string[] = []
  const db: RefreshConsumeDb = {
    refreshToken: {
      updateMany: async ({ where, data }) => {
        const row = rows.get(where.jti)
        if (!row || row.revokedAt !== null) return { count: 0 }
        row.revokedAt = data.revokedAt
        return { count: 1 }
      },
      create: async ({ data }) => {
        rows.set(data.jti, { revokedAt: null })
        created.push(data.jti)
        return data
      }
    }
  }
  return { db, created }
}

test('two parallel refreshes with the same token: one wins, one gets false', async () => {
  const { db, created } = makeConsumeDb()
  const attempt = (newJti: string) =>
    consumeRefreshToken(db, {
      oldJti: 'old-jti',
      oldId: 'old-id',
      newJti,
      familyId: 'family-1',
      deviceId: 'device-1',
      expiresAt: new Date(Date.now() + 60_000)
    })

  const results = await Promise.all([attempt('new-jti-a'), attempt('new-jti-b')])

  assert.deepEqual(results.toSorted(), [false, true])
  assert.equal(created.length, 1, 'only the winner creates a successor token')
})
