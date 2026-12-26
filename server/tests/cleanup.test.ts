// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  isDeadManSwitchDue,
  runCleanup,
  REVOKED_REFRESH_TOKEN_RETENTION_MS,
  STALE_SESSION_KEY_MS,
  UNVERIFIED_PUSH_SUBSCRIPTION_TTL_MS,
  type CleanupDb
} from '../src/jobs/cleanup.js'
import { MEMBERSHIP_ROW_GRACE_MS } from '../src/utils/groupTokens.js'

type Where = Record<string, unknown>

interface Recorder {
  refreshTokenWhere?: Where
  sessionKeyWhere?: Where
  storyWhere?: Where
  storyFindWhere?: Where
  storyActiveFindWhere?: Where
  mailboxWhere?: Where
  reportWhere?: Where
  deletedAccountWhere?: Where
  pushSubscriptionWhere?: Where
  membershipWhere?: Where
  ledgerFindWhere?: Where
  ledgerWhere?: Where
  userFindWhere?: Where
  markedUserIds: string[]
  deletedUserIds: string[]
  purgeCalls: string[]
  tombstones: Array<{ usernameHash: string; expiresAt: Date }>
}

interface FakeOptions {
  refreshTokens?: number
  sessionKeys?: number
  users?: Array<{
    id: string
    usernameHash: string
    lastActiveDay: Date
    autoDestructDays: number | null
  }>
  stories?: number
  storyMedia?: Array<{ mediaObjectKey: string | null }>
  storyActiveMedia?: Array<{ mediaObjectKey: string | null }>
  mailboxItems?: number
  reports?: number
  deletedAccounts?: number
  pushSubscriptions?: number
  memberships?: number
  expiredObjectKeys?: string[]
  purgeFailsFor?: string[]
  failStep?: 'refresh_token' | 'session_key' | 'story' | 'mailbox'
}

function makeDb(options: FakeOptions = {}): { db: CleanupDb; rec: Recorder } {
  const rec: Recorder = {
    markedUserIds: [],
    deletedUserIds: [],
    purgeCalls: [],
    tombstones: []
  }

  const db = {
    refreshToken: {
      async deleteMany(args) {
        if (options.failStep === 'refresh_token') throw new Error('refresh token table missing')
        rec.refreshTokenWhere = args.where as Where
        return { count: options.refreshTokens ?? 0 }
      }
    },
    sessionKey: {
      async deleteMany(args) {
        if (options.failStep === 'session_key') throw new Error('session key table missing')
        rec.sessionKeyWhere = args.where as Where
        return { count: options.sessionKeys ?? 0 }
      }
    },
    user: {
      async findMany(args) {
        rec.userFindWhere = args.where as Where
        return options.users ?? []
      },
      async updateMany(args) {
        const data = args.data as { deletionStartedAt?: Date }
        if (data?.deletionStartedAt) {
          rec.markedUserIds.push((args.where as { id: string }).id)
          return { count: 1 }
        }
        return { count: 0 }
      },
      async deleteMany(args) {
        const where = args.where as { id: string }
        rec.deletedUserIds.push(where.id)
        return { count: 1 }
      }
    },
    mailboxItem: {
      async deleteMany(args) {
        if (options.failStep === 'mailbox') throw new Error('mailbox table missing')
        rec.mailboxWhere = args.where as Where
        return { count: options.mailboxItems ?? 0 }
      }
    },
    mailboxCredential: {
      async deleteMany() {
        return { count: 0 }
      }
    },
    mailboxGrant: {
      async deleteMany() {
        return { count: 0 }
      }
    },
    report: {
      async deleteMany(args) {
        rec.reportWhere = args.where as Where
        return { count: options.reports ?? 0 }
      }
    },
    deletedAccount: {
      async deleteMany(args) {
        rec.deletedAccountWhere = args.where as Where
        return { count: options.deletedAccounts ?? 0 }
      },
      async upsert(args) {
        rec.tombstones.push(args.create)
        return {}
      }
    },
    pushSubscription: {
      async deleteMany(args) {
        rec.pushSubscriptionWhere = args.where as Where
        return { count: options.pushSubscriptions ?? 0 }
      }
    },
    userHiddenConversation: {
      async deleteMany(args) {
        rec.membershipWhere = args.where as Where
        return { count: options.memberships ?? 0 }
      }
    },
    uploadedObject: {
      async findMany(args) {
        rec.ledgerFindWhere = args.where as Where
        return (options.expiredObjectKeys ?? []).map((objectKey) => ({ objectKey }))
      },
      async deleteMany(args) {
        rec.ledgerWhere = args.where as Where
        const keys = (args.where as { objectKey?: { in?: string[] } }).objectKey?.in ?? []
        return { count: keys.length }
      }
    },
    story: {
      async findMany(args) {
        if (options.failStep === 'story') throw new Error('story table missing')
        const where = args.where as Where
        const expiresAt = where.expiresAt as { gt?: unknown; lte?: unknown } | undefined
        if (expiresAt && 'gt' in expiresAt) {
          rec.storyActiveFindWhere = where
          return options.storyActiveMedia ?? []
        }
        rec.storyFindWhere = where
        return options.storyMedia ?? []
      },
      async deleteMany(args) {
        if (options.failStep === 'story') throw new Error('story table missing')
        rec.storyWhere = args.where as Where
        return { count: options.stories ?? 0 }
      }
    }
  }

  const dbWithTx = Object.assign(db, {
    async $transaction(fn: (tx: unknown) => Promise<unknown>) {
      return fn({
        $queryRaw: async () => 1,
        deletedAccount: db.deletedAccount,
        user: db.user
      })
    }
  })

  return { db: dbWithTx as unknown as CleanupDb, rec }
}

const NOW = new Date('2026-10-14T00:00:00.000Z')

test('runCleanup: expired refresh tokens are deleted; revoked only after the retention period', async () => {
  const { db, rec } = makeDb({ refreshTokens: 3 })
  const report = await runCleanup(db, { now: NOW })

  assert.equal(report.refreshTokens, 3)
  assert.deepEqual(rec.refreshTokenWhere, {
    OR: [
      { expiresAt: { lte: NOW } },
      { revokedAt: { not: null, lt: new Date(NOW.getTime() - REVOKED_REFRESH_TOKEN_RETENTION_MS) } }
    ]
  })
  assert.equal(REVOKED_REFRESH_TOKEN_RETENTION_MS, 7 * 24 * 60 * 60 * 1000)
  assert.deepEqual(report.errors, [])
})

test('runCleanup: session keys use the explicit threshold + 30-day staleness from `now`', async () => {
  const { db, rec } = makeDb({ sessionKeys: 5 })
  const report = await runCleanup(db, { now: NOW })

  assert.equal(report.sessionKeys, 5)
  assert.deepEqual(rec.sessionKeyWhere, {
    OR: [
      { expiresAt: { not: null, lte: NOW } },
      { createdAt: { lte: new Date(NOW.getTime() - STALE_SESSION_KEY_MS) } }
    ]
  })
  assert.equal(STALE_SESSION_KEY_MS, 30 * 24 * 60 * 60 * 1000)
})

test('runCleanup: username reservations past retention are deleted', async () => {
  const { db, rec } = makeDb({ deletedAccounts: 2 })
  const report = await runCleanup(db, { now: NOW })

  assert.equal(report.deletedAccounts, 2)
  assert.deepEqual(rec.deletedAccountWhere, { expiresAt: { lte: NOW } })
})

test('runCleanup: reports past retention are deleted, not kept forever', async () => {
  const { db, rec } = makeDb({ reports: 3 })
  const report = await runCleanup(db, { now: NOW })

  assert.equal(report.reports, 3)
  assert.deepEqual(rec.reportWhere, { expiresAt: { lte: NOW } })
})

test('runCleanup: unverified push subscriptions expire after 24 hours', async () => {
  const { db, rec } = makeDb({ pushSubscriptions: 2 })
  const report = await runCleanup(db, { now: NOW })

  assert.equal(report.pushSubscriptions, 2)
  assert.equal(UNVERIFIED_PUSH_SUBSCRIPTION_TTL_MS, 24 * 60 * 60 * 1000)
  // Verified rows are never touched; only unverified rows past the window.
  assert.deepEqual(rec.pushSubscriptionWhere, {
    verifiedAt: null,
    createdAt: { lte: new Date(NOW.getTime() - UNVERIFIED_PUSH_SUBSCRIPTION_TTL_MS) }
  })
})

test('runCleanup: membership rows past the grace window are removed', async () => {
  const { db, rec } = makeDb({ memberships: 2 })
  const report = await runCleanup(db, { now: NOW })

  assert.equal(report.memberships, 2)
  assert.equal(MEMBERSHIP_ROW_GRACE_MS, 30 * 24 * 60 * 60 * 1000)
  assert.deepEqual(rec.membershipWhere, {
    expiresAt: { lte: new Date(NOW.getTime() - MEMBERSHIP_ROW_GRACE_MS) }
  })
})

test('runCleanup: expired stories are physically deleted', async () => {
  const { db, rec } = makeDb({ stories: 4 })
  const report = await runCleanup(db, { now: NOW })

  assert.equal(report.stories, 4)
  assert.deepEqual(rec.storyWhere, { expiresAt: { lte: NOW } })
})

test('runCleanup: an expired story deletes the R2 object before the DB row', async () => {
  const { db, rec } = makeDb({
    stories: 2,
    storyMedia: [
      { mediaObjectKey: 'misc/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      { mediaObjectKey: null },
      { mediaObjectKey: 'misc/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }
    ]
  })
  const deletedObjects: string[][] = []
  const order: string[] = []
  const report = await runCleanup(db, {
    now: NOW,
    deleteObjects: async (keys) => {
      order.push('objects')
      deletedObjects.push(keys)
    }
  })

  assert.equal(report.stories, 2)
  assert.deepEqual(rec.storyFindWhere, { expiresAt: { lte: NOW } })
  assert.deepEqual(
    deletedObjects,
    [['misc/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'misc/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb']],
    'only existing keys are deleted'
  )
  assert.deepEqual(order, ['objects'])
})

test('runCleanup: a story key still used by an active story is not deleted', async () => {
  const { db, rec } = makeDb({
    stories: 1,
    storyMedia: [{ mediaObjectKey: 'misc/shared' }, { mediaObjectKey: 'misc/only-expired' }],
    storyActiveMedia: [{ mediaObjectKey: 'misc/shared' }]
  })
  const deletedObjects: string[][] = []
  await runCleanup(db, {
    now: NOW,
    deleteObjects: async (keys) => {
      deletedObjects.push(keys)
    }
  })

  assert.deepEqual(deletedObjects, [['misc/only-expired']])
  assert.deepEqual(rec.storyActiveFindWhere, {
    mediaObjectKey: { in: ['misc/shared', 'misc/only-expired'] },
    expiresAt: { gt: NOW }
  })
})

test('runCleanup: without media, the story step does not call R2', async () => {
  const { db } = makeDb({ stories: 1, storyMedia: [{ mediaObjectKey: null }] })
  let called = 0
  await runCleanup(db, {
    now: NOW,
    deleteObjects: async () => {
      called += 1
    }
  })
  assert.equal(called, 0)
})

test('runCleanup: the dead man switch deletes the R2 object BEFORE the sealed row', async () => {
  const due = {
    id: 'user-due',
    usernameHash: 'hash-due',
    lastActiveDay: new Date('2026-09-01T00:00:00.000Z'),
    autoDestructDays: 30
  }
  const { db } = makeDb({ users: [due] })
  const order: string[] = []

  await runCleanup(db, {
    now: NOW,
    purgeObjects: async () => {
      order.push('objects')
    },
    purgeUser: async () => {
      order.push('sealed-rows')
    }
  })

  assert.deepEqual(
    order,
    ['objects', 'sealed-rows'],
    'the R2 ledger must be deleted first; if R2 fails, the object mapping is not lost'
  )
})

test('runCleanup: an R2 failure holds the account deletion for retry', async () => {
  const users = [
    {
      id: 'user-r2-fail',
      usernameHash: 'hash-r2-fail',
      lastActiveDay: new Date('2026-08-01T00:00:00.000Z'),
      autoDestructDays: 7
    }
  ]
  const { db, rec } = makeDb({ users })
  let purged = false
  const report = await runCleanup(db, {
    now: NOW,
    purgeObjects: async () => {
      throw new Error('R2 down')
    },
    purgeUser: async () => {
      purged = true
    }
  })

  assert.equal(report.accounts, 0)
  assert.equal(purged, false, 'the sealed row is not deleted before the object succeeds')
  assert.deepEqual(rec.deletedUserIds, [], 'the account is not deleted while media is not clean')
  assert.match(report.errors[0]!, /^account: R2 down$/)
})

test('runCleanup: the dead man switch only handles past-due accounts', async () => {
  const due = {
    id: 'user-due',
    usernameHash: 'hash-due',
    lastActiveDay: new Date('2026-09-01T00:00:00.000Z'),
    autoDestructDays: 30
  }
  const notDue = {
    id: 'user-fresh',
    usernameHash: 'hash-fresh',
    lastActiveDay: new Date('2026-10-13T00:00:00.000Z'),
    autoDestructDays: 30
  }
  const noSwitch = {
    id: 'user-keep',
    usernameHash: 'hash-keep',
    lastActiveDay: new Date('2020-01-01T00:00:00.000Z'),
    autoDestructDays: null
  }

  const { db, rec } = makeDb({ users: [due, notDue, noSwitch] })
  const purged: string[] = []
  const report = await runCleanup(db, {
    now: NOW,
    purgeUser: async (id) => {
      purged.push(id)
    }
  })

  assert.equal(report.accounts, 1)
  assert.deepEqual(purged, ['user-due'])
  assert.deepEqual(rec.markedUserIds, ['user-due'], 'presign must be rejected once purge starts')
  assert.deepEqual(rec.deletedUserIds, ['user-due'])
  assert.deepEqual(rec.userFindWhere, { autoDestructDays: { not: null } })
})

test("runCleanup: one account's purge failure does not hold other accounts and does not leak ids", async () => {
  const users = [
    {
      id: 'user-broken',
      usernameHash: 'hash-broken',
      lastActiveDay: new Date('2026-08-01T00:00:00.000Z'),
      autoDestructDays: 7
    },
    {
      id: 'user-ok',
      usernameHash: 'hash-ok',
      lastActiveDay: new Date('2026-08-01T00:00:00.000Z'),
      autoDestructDays: 7
    }
  ]
  const { db, rec } = makeDb({ users })
  const report = await runCleanup(db, {
    now: NOW,
    purgeUser: async (id) => {
      if (id === 'user-broken') throw new Error('sealed row broken')
    }
  })

  assert.equal(report.accounts, 1)
  assert.deepEqual(rec.deletedUserIds, ['user-ok'])
  assert.equal(report.errors.length, 1)
  assert.match(report.errors[0]!, /^account: sealed row broken$/)
  assert.ok(!report.errors.join(' ').includes('user-broken'))
})

test('runCleanup: dormant deletion writes the username tombstone and revokes access', async () => {
  const due = {
    id: 'user-due',
    usernameHash: 'hash-due',
    lastActiveDay: new Date('2026-09-01T00:00:00.000Z'),
    autoDestructDays: 30
  }
  const { db, rec } = makeDb({ users: [due] })
  const revoked: string[] = []
  const report = await runCleanup(db, {
    now: NOW,
    deletedAccountRetentionDays: 14,
    revokeAccess: async (id) => {
      revoked.push(id)
    }
  })

  assert.equal(report.accounts, 1)
  assert.equal(rec.tombstones.length, 1)
  assert.equal(rec.tombstones[0]!.usernameHash, 'hash-due')
  assert.equal(rec.tombstones[0]!.expiresAt.getTime(), NOW.getTime() + 14 * 24 * 60 * 60 * 1000)
  assert.deepEqual(revoked, ['user-due'])
})

test("runCleanup: one step's failure does not stop the next step", async () => {
  const { db, rec } = makeDb({
    refreshTokens: 1,
    sessionKeys: 1,
    stories: 1,
    failStep: 'refresh_token'
  })
  const report = await runCleanup(db, { now: NOW })

  assert.equal(report.refreshTokens, 0, 'a failed step does not report a fake count')
  assert.equal(report.sessionKeys, 1)
  assert.equal(report.stories, 1)
  assert.equal(report.errors.length, 1)
  assert.match(report.errors[0]!, /^refresh_token: /)
  assert.deepEqual(rec.deletedUserIds, [])
})

test('runCleanup: clean database → zero, no errors', async () => {
  const { db } = makeDb()
  const report = await runCleanup(db, { now: NOW })

  assert.deepEqual(
    {
      refreshTokens: report.refreshTokens,
      sessionKeys: report.sessionKeys,
      accounts: report.accounts,
      stories: report.stories,
      mailboxItems: report.mailboxItems,
      reports: report.reports,
      deletedAccounts: report.deletedAccounts,
      pushSubscriptions: report.pushSubscriptions,
      memberships: report.memberships,
      uploadedObjects: report.uploadedObjects,
      errors: report.errors
    },
    {
      refreshTokens: 0,
      sessionKeys: 0,
      accounts: 0,
      stories: 0,
      mailboxItems: 0,
      reports: 0,
      deletedAccounts: 0,
      pushSubscriptions: 0,
      memberships: 0,
      uploadedObjects: 0,
      errors: []
    }
  )
})

test('runCleanup: objects with deleteAt are physically deleted, not permanent rows', async () => {
  const keys = ['attachments/expired-a', 'attachments/expired-b']
  const { db, rec } = makeDb({ expiredObjectKeys: keys })
  const order: string[] = []
  const deleted: string[][] = []
  const report = await runCleanup(db, {
    now: NOW,
    deleteObjects: async (batch) => {
      order.push('objects')
      deleted.push(batch)
    }
  })

  assert.equal(report.uploadedObjects, 2)
  assert.deepEqual(rec.ledgerFindWhere, { deleteAt: { not: null, lte: NOW } })
  assert.deepEqual(deleted, [keys])
  assert.deepEqual(order, ['objects'])
  assert.deepEqual(rec.ledgerWhere, { objectKey: { in: keys } })
})

test('runCleanup: expired objects are not deleted when the R2 deleter is unavailable', async () => {
  const { db } = makeDb({ expiredObjectKeys: ['attachments/expired'] })
  const report = await runCleanup(db, { now: NOW })
  assert.equal(report.uploadedObjects, 0)
  assert.match(report.errors[0]!, /^upload_expiry: object deleter is unavailable/)
})

test('isDeadManSwitchDue: exactly at the deadline is not destroyed yet', () => {
  const user = { lastActiveDay: new Date('2026-09-14T00:00:00.000Z'), autoDestructDays: 30 }
  assert.equal(isDeadManSwitchDue(user, new Date('2026-10-14T00:00:00.000Z')), false)
  assert.equal(isDeadManSwitchDue(user, new Date('2026-10-14T00:00:00.001Z')), true)
  assert.equal(
    isDeadManSwitchDue({ ...user, autoDestructDays: null }, new Date('2030-01-01T00:00:00.000Z')),
    false
  )
  assert.equal(
    isDeadManSwitchDue({ ...user, autoDestructDays: 0 }, new Date('2030-01-01T00:00:00.000Z')),
    false
  )
})
