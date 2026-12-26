// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { MEMBERSHIP_ROW_GRACE_MS } from '../utils/groupTokens.js'
import { deleteUserWithTombstone, type UserDeletionDb } from '../utils/accountDeletion.js'

// No identity of any kind: the step name only feeds reports.
export type CleanupStep =
  | 'refresh_token'
  | 'session_key'
  | 'account'
  | 'story'
  | 'mailbox'
  | 'report'
  | 'deleted_account'
  | 'push_subscription'
  | 'membership'
  | 'upload_expiry'

export interface CleanupCounts {
  refreshTokens: number
  sessionKeys: number
  accounts: number
  stories: number
  mailboxItems: number
  reports: number
  deletedAccounts: number
  pushSubscriptions: number
  memberships: number
  uploadedObjects: number
}

export interface CleanupReport extends CleanupCounts {
  errors: string[]
}

export const STALE_SESSION_KEY_MS = 30 * 24 * 60 * 60 * 1000

export const UNVERIFIED_PUSH_SUBSCRIPTION_TTL_MS = 24 * 60 * 60 * 1000

const MAX_EXPIRED_OBJECTS_PER_RUN = 1000

export const REVOKED_REFRESH_TOKEN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

export interface CleanupDb {
  refreshToken: {
    deleteMany(args?: unknown): Promise<{ count: number }>
  }
  sessionKey: {
    deleteMany(args?: unknown): Promise<{ count: number }>
  }
  user: {
    findMany(args?: unknown): Promise<
      Array<{
        id: string
        usernameHash: string
        lastActiveDay: Date
        autoDestructDays: number | null
      }>
    >
    updateMany(args?: unknown): Promise<{ count: number }>
    deleteMany(args?: unknown): Promise<{ count: number }>
  }
  story: {
    findMany(args?: unknown): Promise<Array<{ mediaObjectKey: string | null }>>
    deleteMany(args?: unknown): Promise<{ count: number }>
  }
  mailboxItem: {
    deleteMany(args?: unknown): Promise<{ count: number }>
  }
  mailboxCredential: {
    deleteMany(args?: unknown): Promise<{ count: number }>
  }
  mailboxGrant: {
    deleteMany(args?: unknown): Promise<{ count: number }>
  }
  report: {
    deleteMany(args?: unknown): Promise<{ count: number }>
  }
  deletedAccount: {
    deleteMany(args?: unknown): Promise<{ count: number }>
  }
  pushSubscription: {
    deleteMany(args?: unknown): Promise<{ count: number }>
  }
  userHiddenConversation: {
    deleteMany(args?: unknown): Promise<{ count: number }>
  }
  uploadedObject: {
    findMany(args?: unknown): Promise<Array<{ objectKey: string }>>
    deleteMany(args?: unknown): Promise<{ count: number }>
  }
}

export interface CleanupOptions {
  now?: Date
  purgeUser?: (userId: string) => Promise<void>
  purgeObjects?: (userId: string) => Promise<unknown>
  deleteObjects?: (keys: string[]) => Promise<unknown>
  revokeAccess?: (userId: string) => Promise<void>
  deletedAccountRetentionDays?: number
  log?: (message: string) => void
}

export function isDeadManSwitchDue(
  user: { lastActiveDay: Date; autoDestructDays: number | null },
  now: Date
): boolean {
  if (!user.autoDestructDays) return false
  const deadline = new Date(user.lastActiveDay)
  deadline.setDate(deadline.getDate() + user.autoDestructDays)
  return now > deadline
}

export async function runCleanup(
  db: CleanupDb,
  options: CleanupOptions = {}
): Promise<CleanupReport> {
  const now = options.now ?? new Date()
  const purgeUser = options.purgeUser ?? (async () => {})
  const log = options.log ?? (() => {})
  const tombstoneRetentionDays = options.deletedAccountRetentionDays ?? 30

  const report: CleanupReport = {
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

  const step = async <T>(name: CleanupStep, run: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await run()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      report.errors.push(`${name}: ${message}`)
      log(`[Cleanup] step ${name} failed: ${message}`)
      return undefined
    }
  }

  await step('refresh_token', async () => {
    const revokedBefore = new Date(now.getTime() - REVOKED_REFRESH_TOKEN_RETENTION_MS)
    const deleted = await db.refreshToken.deleteMany({
      where: {
        OR: [{ expiresAt: { lte: now } }, { revokedAt: { not: null, lt: revokedBefore } }]
      }
    })
    report.refreshTokens = deleted.count
    if (deleted.count > 0) log(`[Cleanup] ${deleted.count} expired/revoked refresh tokens deleted.`)
  })

  await step('session_key', async () => {
    const staleBefore = new Date(now.getTime() - STALE_SESSION_KEY_MS)
    const deleted = await db.sessionKey.deleteMany({
      where: {
        OR: [{ expiresAt: { not: null, lte: now } }, { createdAt: { lte: staleBefore } }]
      }
    })
    report.sessionKeys = deleted.count
    if (deleted.count > 0) log(`[Cleanup] ${deleted.count} expired/stale session keys deleted.`)
  })

  await step('account', async () => {
    const candidates = await db.user.findMany({
      where: { autoDestructDays: { not: null } },
      select: { id: true, usernameHash: true, lastActiveDay: true, autoDestructDays: true }
    })
    for (const user of candidates) {
      if (!isDeadManSwitchDue(user, now)) continue
      try {
        await db.user.updateMany({
          where: { id: user.id },
          data: { deletionStartedAt: now }
        })

        if (options.purgeObjects) await options.purgeObjects(user.id)
        await purgeUser(user.id)
        await deleteUserWithTombstone(db as unknown as UserDeletionDb, {
          userId: user.id,
          usernameHash: user.usernameHash,
          retentionDays: tombstoneRetentionDays,
          now
        })
        report.accounts += 1
        if (options.revokeAccess) {
          await options.revokeAccess(user.id).catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error)
            report.errors.push(`account_revoke: ${message}`)
            log(`[Cleanup] failed to revoke dormant account access: ${message}`)
          })
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        report.errors.push(`account: ${message}`)
        log(`[Cleanup] failed to destroy dormant account: ${message}`)
      }
    }
    if (report.accounts > 0) log(`[Cleanup] ${report.accounts} dormant accounts destroyed.`)
  })
  await step('mailbox', async () => {
    const deleted = await db.mailboxItem.deleteMany({ where: { expiresAt: { lte: now } } })
    report.mailboxItems = deleted.count
    if (report.mailboxItems > 0) {
      log(`[Cleanup] ${report.mailboxItems} expired mailbox items deleted.`)
    }
    await db.mailboxCredential.deleteMany({ where: { expiresAt: { lte: now } } })
    await db.mailboxGrant.deleteMany({ where: { expiresAt: { lte: now } } })
  })
  await step('report', async () => {
    const deleted = await db.report.deleteMany({ where: { expiresAt: { lte: now } } })
    report.reports = deleted.count
    if (deleted.count > 0) log(`[Cleanup] ${deleted.count} expired reports deleted.`)
  })
  await step('deleted_account', async () => {
    const deleted = await db.deletedAccount.deleteMany({ where: { expiresAt: { lte: now } } })
    report.deletedAccounts = deleted.count
    if (deleted.count > 0) log(`[Cleanup] ${deleted.count} expired username reservations deleted.`)
  })
  await step('push_subscription', async () => {
    const staleBefore = new Date(now.getTime() - UNVERIFIED_PUSH_SUBSCRIPTION_TTL_MS)
    const deleted = await db.pushSubscription.deleteMany({
      where: { verifiedAt: null, createdAt: { lte: staleBefore } }
    })
    report.pushSubscriptions = deleted.count
    if (deleted.count > 0) log(`[Cleanup] ${deleted.count} unverified push subscription removed.`)
  })
  await step('membership', async () => {
    const expiredBefore = new Date(now.getTime() - MEMBERSHIP_ROW_GRACE_MS)
    const deleted = await db.userHiddenConversation.deleteMany({
      where: { expiresAt: { lte: expiredBefore } }
    })
    report.memberships = deleted.count
    if (deleted.count > 0) log(`[Cleanup] ${deleted.count} expired membership rows removed.`)
  })

  await step('story', async () => {
    if (options.deleteObjects) {
      const expired = await db.story.findMany({
        where: { expiresAt: { lte: now } },
        select: { mediaObjectKey: true }
      })
      const keys = expired
        .map((row) => row.mediaObjectKey)
        .filter((key): key is string => typeof key === 'string' && key.length > 0)
      let deletable = keys
      if (keys.length > 0) {
        const active = await db.story.findMany({
          where: { mediaObjectKey: { in: keys }, expiresAt: { gt: now } },
          select: { mediaObjectKey: true }
        })
        const shared = new Set(
          active
            .map((row) => row.mediaObjectKey)
            .filter((key): key is string => typeof key === 'string' && key.length > 0)
        )
        deletable = keys.filter((key) => !shared.has(key))
      }
      if (deletable.length > 0) await options.deleteObjects(deletable)
    }
    const deleted = await db.story.deleteMany({ where: { expiresAt: { lte: now } } })
    report.stories = deleted.count
    if (deleted.count > 0) log(`[Cleanup] ${deleted.count} expired stories deleted.`)
  })

  await step('upload_expiry', async () => {
    const expired = await db.uploadedObject.findMany({
      where: { deleteAt: { not: null, lte: now } },
      select: { objectKey: true },
      take: MAX_EXPIRED_OBJECTS_PER_RUN
    })
    const keys = expired
      .map((row) => row.objectKey)
      .filter((key): key is string => typeof key === 'string' && key.length > 0)
    if (keys.length === 0) return
    if (!options.deleteObjects) {
      throw new Error('object deleter is unavailable; ledger row kept')
    }
    await options.deleteObjects(keys)
    await db.uploadedObject.deleteMany({ where: { objectKey: { in: keys } } })
    report.uploadedObjects = keys.length
    log(`[Cleanup] ${keys.length} expired R2 objects deleted.`)
  })

  return report
}
