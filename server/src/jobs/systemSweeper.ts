// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import cron from 'node-cron'
import { prisma } from '../lib/prisma.js'
import { redisClient } from '../lib/redis.js'
import { env } from '../config.js'
import { revokeDeletedAccountAccess, type AccountRevokeRedis } from '../utils/accountDeletion.js'
import { purgeSealedUserRows } from '../utils/routingIdentity.js'
import {
  deleteObjectsAndForget,
  purgeUserCloudObjects,
  type UploadLedgerDb
} from '../utils/uploadsLedger.js'
import { runCleanup } from './cleanup.js'
import { abortStaleMultipartUploads, r2Configured } from '../utils/r2.js'
import { PENDING_UPLOAD_TTL_SECONDS } from '../utils/uploadLimits.js'
import { runWithJobLock } from '../utils/jobLock.js'
import {
  incCounter,
  observeHistogram,
  setGauge,
  nowSeconds,
  SWEEPER_DURATION,
  SWEEPER_LAST_RUN,
  SWEEPER_DELETED
} from '../utils/metrics.js'

export async function sweepOnce(now: Date = new Date()): Promise<{ result: 'ok' | 'error' }> {
  const startedAt = Date.now()
  let result: 'ok' | 'error' = 'ok'
  try {
    const ledgerDb = prisma as unknown as UploadLedgerDb
    const report = await runCleanup(prisma, {
      now,
      purgeObjects: (userId) => purgeUserCloudObjects(ledgerDb, userId),
      deleteObjects: (keys) => deleteObjectsAndForget(ledgerDb, keys),
      purgeUser: (userId) => purgeSealedUserRows(prisma, userId),
      revokeAccess: (userId) =>
        revokeDeletedAccountAccess(redisClient as unknown as AccountRevokeRedis, prisma, userId),
      deletedAccountRetentionDays: env.deletedAccountRetentionDays,
      log: (message) => console.log(message)
    })

    // Incomplete multipart uploads never became objects, so only the bucket listing finds them.
    if (r2Configured()) {
      try {
        await abortStaleMultipartUploads(
          new Date(now.getTime() - PENDING_UPLOAD_TTL_SECONDS * 1000)
        )
      } catch (error) {
        console.error('[Cron] Failed to abort stale multipart uploads:', error)
        report.errors.push('multipart_cleanup: failed')
      }
    }

    const perStep: Array<[string, number]> = [
      ['refresh_token', report.refreshTokens],
      ['session_key', report.sessionKeys],
      ['account', report.accounts],
      ['story', report.stories],
      ['upload_expiry', report.uploadedObjects]
    ]
    for (const [kind, count] of perStep) {
      if (count > 0) incCounter(SWEEPER_DELETED, { kind }, count)
    }

    if (report.errors.length > 0) {
      result = 'error'
      console.error('[Cron] Cleanup finished with partial failures:', report.errors.join(' | '))
    }
    return { result }
  } catch (error) {
    result = 'error'
    console.error('[Cron] Failed to clean up the database:', error)
    return { result }
  } finally {
    // Recorded in finally so a failed round still shows up.
    observeHistogram(SWEEPER_DURATION, (Date.now() - startedAt) / 1000, { result })
    setGauge(SWEEPER_LAST_RUN, nowSeconds(), { result })
  }
}

export const startSystemSweeper = () => {
  console.log('🧹 System Sweeper Job scheduled (Daily at 00:00)...')

  cron.schedule('0 0 * * *', () =>
    runWithJobLock('system-sweeper', 3600, async () => {
      console.log('[Cron] Starting the daily database cleanup...')
      await sweepOnce()
    })
  )
}
