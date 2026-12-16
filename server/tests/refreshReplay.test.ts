// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_REFRESH_REPLAY_GRACE_MS,
  MAX_REFRESH_REPLAY_GRACE_MS,
  classifyRefreshReplay,
  loadLiveRefreshTip,
  refreshReplayGraceMs,
  sessionEndedError,
  type LiveRefreshTip,
  type RefreshReplayDb
} from '../src/utils/refreshReplay.js'

const NOW = 1_800_000_000_000

function tip(overrides: Partial<LiveRefreshTip> = {}): LiveRefreshTip {
  return {
    id: 'tip-id',
    replacesId: 'presented-id',
    createdAt: new Date(NOW - 1_000),
    ...overrides
  }
}

test('family with no live token → session_ended, not a hijack alarm', () => {
  assert.equal(
    classifyRefreshReplay({ presentedId: 'presented-id', tip: null, now: NOW }),
    'session_ended'
  )
  const err = sessionEndedError()
  assert.equal(err.status, 401)
  assert.match(err.message, /Session has ended/)
})

test('retry after a lost rotation response (direct predecessor, still fresh) → benign', () => {
  assert.equal(
    classifyRefreshReplay({ presentedId: 'presented-id', tip: tip(), now: NOW }),
    'benign'
  )
})

test('outside the tolerance window → reuse', () => {
  const stale = tip({ createdAt: new Date(NOW - DEFAULT_REFRESH_REPLAY_GRACE_MS - 1) })
  assert.equal(
    classifyRefreshReplay({ presentedId: 'presented-id', tip: stale, now: NOW }),
    'reuse'
  )
})

test('tip is not a direct successor → still reuse even if just created', () => {
  assert.equal(
    classifyRefreshReplay({
      presentedId: 'presented-id',
      tip: tip({ replacesId: 'some-other-token' }),
      now: NOW
    }),
    'reuse'
  )
  assert.equal(
    classifyRefreshReplay({
      presentedId: 'presented-id',
      tip: tip({ replacesId: null }),
      now: NOW
    }),
    'reuse'
  )
})

test('a tip with a future createdAt is not treated as benign (clock skew)', () => {
  assert.equal(
    classifyRefreshReplay({
      presentedId: 'presented-id',
      tip: tip({ createdAt: new Date(NOW + 5_000) }),
      now: NOW
    }),
    'reuse'
  )
})

interface FakeRow {
  id: string
  familyId: string
  deviceId: string
  replacedById: string | null
  createdAt: Date
  revokedAt: Date | null
}

function fakeRefreshDb(rows: FakeRow[]): {
  db: RefreshReplayDb
  calls: Array<{ where: Record<string, unknown> }>
} {
  const calls: Array<{ where: Record<string, unknown> }> = []
  const db: RefreshReplayDb = {
    refreshToken: {
      async findFirst(args) {
        calls.push({ where: args.where as unknown as Record<string, unknown> })
        const live = rows
          .filter(
            (row) =>
              row.familyId === args.where.familyId &&
              row.deviceId === args.where.deviceId &&
              row.revokedAt === null
          )
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        const row = live[0]
        return row ? { id: row.id, replacedById: row.replacedById, createdAt: row.createdAt } : null
      }
    }
  }
  return { db, calls }
}

test('the live tip is read without a replacedById filter, so rotation retry is truly benign', async () => {
  const t0 = new Date(NOW - 10_000)
  const t1 = new Date(NOW - 1_000)
  const { db, calls } = fakeRefreshDb([
    {
      id: 'r1',
      familyId: 'fam',
      deviceId: 'dev',
      replacedById: null,
      createdAt: t0,
      revokedAt: new Date(NOW - 1_000)
    },
    {
      id: 'r2',
      familyId: 'fam',
      deviceId: 'dev',
      replacedById: 'r1',
      createdAt: t1,
      revokedAt: null
    }
  ])

  const tip = await loadLiveRefreshTip(db, 'fam', 'dev')
  assert.deepEqual(tip, { id: 'r2', replacesId: 'r1', createdAt: t1 })
  assert.equal('replacedById' in (calls[0]?.where ?? {}), false)
  assert.equal(classifyRefreshReplay({ presentedId: 'r1', tip, now: NOW }), 'benign')
})

test('chain advanced two steps → not a direct successor, still reuse', async () => {
  const { db } = fakeRefreshDb([
    {
      id: 'r1',
      familyId: 'fam',
      deviceId: 'dev',
      replacedById: null,
      createdAt: new Date(NOW - 30_000),
      revokedAt: new Date(NOW - 20_000)
    },
    {
      id: 'r2',
      familyId: 'fam',
      deviceId: 'dev',
      replacedById: 'r1',
      createdAt: new Date(NOW - 20_000),
      revokedAt: new Date(NOW - 5_000)
    },
    {
      id: 'r3',
      familyId: 'fam',
      deviceId: 'dev',
      replacedById: 'r2',
      createdAt: new Date(NOW - 5_000),
      revokedAt: null
    }
  ])

  const tip = await loadLiveRefreshTip(db, 'fam', 'dev')
  assert.equal(tip?.id, 'r3')
  assert.equal(classifyRefreshReplay({ presentedId: 'r1', tip, now: NOW }), 'reuse')
})

test('family with no live token → loader null → session_ended', async () => {
  const { db } = fakeRefreshDb([
    {
      id: 'r1',
      familyId: 'fam',
      deviceId: 'dev',
      replacedById: null,
      createdAt: new Date(NOW - 10_000),
      revokedAt: new Date(NOW - 5_000)
    }
  ])
  const tip = await loadLiveRefreshTip(db, 'fam', 'dev')
  assert.equal(tip, null)
  assert.equal(classifyRefreshReplay({ presentedId: 'r1', tip, now: NOW }), 'session_ended')
})

test('grace from env: default when empty/invalid, clamped to maximum', () => {
  assert.equal(refreshReplayGraceMs({}), DEFAULT_REFRESH_REPLAY_GRACE_MS)
  assert.equal(
    refreshReplayGraceMs({ REFRESH_REPLAY_GRACE_MS: '' }),
    DEFAULT_REFRESH_REPLAY_GRACE_MS
  )
  assert.equal(
    refreshReplayGraceMs({ REFRESH_REPLAY_GRACE_MS: 'abc' }),
    DEFAULT_REFRESH_REPLAY_GRACE_MS
  )
  assert.equal(
    refreshReplayGraceMs({ REFRESH_REPLAY_GRACE_MS: '-5' }),
    DEFAULT_REFRESH_REPLAY_GRACE_MS
  )
  assert.equal(refreshReplayGraceMs({ REFRESH_REPLAY_GRACE_MS: '60000' }), 60_000)
  assert.equal(
    refreshReplayGraceMs({ REFRESH_REPLAY_GRACE_MS: String(MAX_REFRESH_REPLAY_GRACE_MS * 10) }),
    MAX_REFRESH_REPLAY_GRACE_MS
  )
})
