// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { Router } from 'express'
import { z } from 'zod'

import { env } from '../config.js'
import { prisma } from '../lib/prisma.js'
import { redisClient } from '../lib/redis.js'
import { requireAuth } from '../middleware/auth.js'
import { generalLimiter, uploadLimiter } from '../middleware/rateLimiter.js'
import { openAtRest, sealAtRest } from '../utils/atRestSecrets.js'
import { ApiError } from '../utils/errors.js'
import { zodValidate } from '../utils/validate.js'
import type { LinkingSealer, LinkingStore } from '../utils/deviceLinking.js'
import {
  burnHistory,
  markHistoryReady,
  readHistoryState,
  recordHistoryPresign
} from '../utils/linkHistory.js'
import {
  checkHistoryObject,
  deriveLinkHistoryObjectKey,
  historySizeLimit,
  validateHistorySize
} from '../utils/linkHistoryObject.js'
import { LINK_HISTORY_OPS, incCounter } from '../utils/metrics.js'
import {
  deleteR2File,
  getPresignedDownloadUrl,
  getPresignedUploadUrl,
  headR2Object,
  r2Configured
} from '../utils/r2.js'

const router: Router = Router()

const linkStore: LinkingStore = {
  get: (key) => redisClient.get(key),
  setEx: (key, ttlSeconds, value) => redisClient.setEx(key, ttlSeconds, value),
  del: async (...keys) => {
    if (keys.length === 0) return 0
    return redisClient.del(keys)
  },
  getDel: (key) => redisClient.getDel(key),
  compareAndSet: async (key, expected, value, ttlSeconds) => {
    const result = await redisClient.eval(
      `local current = redis.call('GET', KEYS[1])
if current == ARGV[1] then
  redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
  return 1
end
return 0`,
      { keys: [key], arguments: [expected, value, String(ttlSeconds)] }
    )
    return Number(result) === 1
  }
}

const linkSealer: LinkingSealer = { seal: sealAtRest, open: openAtRest }

export const LINK_HISTORY_UPLOAD_WINDOW_MS = 30 * 60 * 1000

type HistoryOp = 'presign' | 'ready' | 'abort' | 'download' | 'consume'

function countHistory(op: HistoryOp, result: 'ok' | 'denied' | 'missing' | 'error'): void {
  incCounter(LINK_HISTORY_OPS, { op, result })
}

function countHistoryFailure(op: HistoryOp, error: unknown): void {
  countHistory(op, error instanceof ApiError && error.status < 500 ? 'denied' : 'error')
}

async function assertFreshDeviceOfUser(userId: string, deviceId: string): Promise<void> {
  const device = await prisma.device.findUnique({
    where: { id: deviceId },
    select: { userId: true, createdAt: true }
  })
  if (!device || device.userId !== userId) {
    throw new ApiError(403, 'Device does not belong to this account.')
  }
  if (Date.now() - device.createdAt.getTime() > LINK_HISTORY_UPLOAD_WINDOW_MS) {
    throw new ApiError(409, 'DEVICE_LINK_WINDOW_CLOSED')
  }
}

async function accountTier(userId: string): Promise<{ isVerified: boolean }> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { isVerified: true }
  })
  return { isVerified: Boolean(user?.isVerified) }
}

router.post(
  '/presign',
  requireAuth,
  uploadLimiter,
  zodValidate({
    body: z.object({
      deviceId: z.string().min(8).max(64),
      size: z.number().int().positive(),
      urlTtl: z.number().int().optional()
    })
  }),
  async (req, res, next) => {
    try {
      if (!req.user) throw new ApiError(401, 'Unauthorized')
      const { deviceId, size, urlTtl } = req.body as {
        deviceId: string
        size: number
        urlTtl?: number
      }

      if (!r2Configured()) throw new ApiError(503, 'LINK_HISTORY_UNAVAILABLE')

      await assertFreshDeviceOfUser(req.user.id, deviceId)

      const account = await accountTier(req.user.id)
      const decision = validateHistorySize(size, urlTtl, {
        verified: account.isVerified
      })
      if (!decision.ok) throw new ApiError(decision.status, decision.error)

      const key = deriveLinkHistoryObjectKey(env.backupKeySecret, deviceId)
      const uploadUrl = await getPresignedUploadUrl(
        key,
        'application/octet-stream',
        decision.urlTtl,
        decision.size
      )

      await recordHistoryPresign(linkStore, linkSealer, deviceId, decision.size)

      countHistory('presign', 'ok')
      res.json({ uploadUrl, size: decision.size, urlTtl: decision.urlTtl })
    } catch (error) {
      countHistoryFailure('presign', error)
      next(error)
    }
  }
)

router.get('/limits', requireAuth, generalLimiter, async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Unauthorized')
    const account = await accountTier(req.user.id)
    res.json({
      maxBytes: historySizeLimit({ verified: account.isVerified }),
      verified: account.isVerified,
      available: r2Configured()
    })
  } catch (error) {
    next(error)
  }
})

router.post(
  '/ready',
  requireAuth,
  generalLimiter,
  zodValidate({
    body: z.object({
      deviceId: z.string().min(8).max(64),
      size: z.number().int().positive(),
      digest: z.string().min(1).max(128),
      sealedKey: z.string().min(1).max(4096),
      records: z.number().int().positive(),
      signature: z.string().regex(/^[A-Za-z0-9_-]{4412}$/),
      signingKeyV2: z.string().regex(/^[A-Za-z0-9_-]{2603}$/)
    })
  }),
  async (req, res, next) => {
    try {
      if (!req.user) throw new ApiError(401, 'Unauthorized')
      if (!req.deviceId) throw new ApiError(401, 'Unauthorized')
      const { deviceId, size, digest, sealedKey, records, signature, signingKeyV2 } = req.body as {
        deviceId: string
        size: number
        digest: string
        sealedKey: string
        records: number
        signature: string
        signingKeyV2: string
      }

      await assertFreshDeviceOfUser(req.user.id, deviceId)

      const uploader = await prisma.device.findUnique({
        where: { id: req.deviceId },
        select: { userId: true, signingKeyV2: true }
      })
      if (!uploader || uploader.userId !== req.user.id) {
        throw new ApiError(403, 'Device does not belong to this account.')
      }
      if (!uploader.signingKeyV2) throw new ApiError(409, 'SIGNER_KEY_MISSING')
      const submitted = Buffer.from(signingKeyV2, 'base64url')
      if (!Buffer.from(uploader.signingKeyV2).equals(submitted)) {
        throw new ApiError(403, 'SIGNER_KEY_MISMATCH')
      }

      const objectCheck = checkHistoryObject(
        await headR2Object(deriveLinkHistoryObjectKey(env.backupKeySecret, deviceId)),
        size
      )
      if (!objectCheck.ok) throw new ApiError(objectCheck.status, objectCheck.error)

      const ready = await markHistoryReady(linkStore, linkSealer, deviceId, {
        size,
        digest,
        sealedKey,
        records,
        signature,
        signingKeyV2
      })
      if (!ready.ok) {
        throw new ApiError(409, `HISTORY_${ready.reason.toUpperCase()}`)
      }

      countHistory('ready', 'ok')
      res.json({ ok: true, size: ready.state.size })
    } catch (error) {
      countHistoryFailure('ready', error)
      next(error)
    }
  }
)

router.post(
  '/abort',
  requireAuth,
  generalLimiter,
  zodValidate({ body: z.object({ deviceId: z.string().min(8).max(64) }) }),
  async (req, res, next) => {
    try {
      if (!req.user) throw new ApiError(401, 'Unauthorized')
      const { deviceId } = req.body as { deviceId: string }
      await assertFreshDeviceOfUser(req.user.id, deviceId)

      const key = deriveLinkHistoryObjectKey(env.backupKeySecret, deviceId)
      await deleteR2File(key).catch(() => {})
      await burnHistory(linkStore, linkSealer, deviceId)

      countHistory('abort', 'ok')
      res.json({ ok: true })
    } catch (error) {
      countHistoryFailure('abort', error)
      next(error)
    }
  }
)

router.get('/', requireAuth, generalLimiter, async (req, res, next) => {
  try {
    if (!req.deviceId) throw new ApiError(401, 'Unauthorized')
    const state = await readHistoryState(linkStore, linkSealer, req.deviceId)
    if (!state) return res.json({ state: 'none' as const })
    res.json({ state: 'ready' as const, size: state.size, digest: state.digest })
  } catch (error) {
    next(error)
  }
})

router.post('/download', requireAuth, generalLimiter, async (req, res, next) => {
  try {
    if (!req.deviceId) throw new ApiError(401, 'Unauthorized')
    const state = await readHistoryState(linkStore, linkSealer, req.deviceId)
    if (!state) {
      countHistory('download', 'missing')
      throw new ApiError(404, 'NO_HISTORY')
    }

    const key = deriveLinkHistoryObjectKey(env.backupKeySecret, req.deviceId)
    const urlTtl = 300
    const downloadUrl = await getPresignedDownloadUrl(key, urlTtl)

    countHistory('download', 'ok')
    res.json({
      downloadUrl,
      sealedKey: state.sealedKey,
      size: state.size,
      digest: state.digest,
      records: state.records,
      deviceId: req.deviceId,
      signature: state.signature,
      signerSigningKeyV2: state.signingKeyV2,
      urlTtl
    })
  } catch (error) {
    if (!(error instanceof ApiError && error.message === 'NO_HISTORY')) {
      countHistoryFailure('download', error)
    }
    next(error)
  }
})

router.post(
  '/consume',
  requireAuth,
  generalLimiter,
  zodValidate({ body: z.object({ digest: z.string().min(1).max(128) }) }),
  async (req, res, next) => {
    try {
      if (!req.deviceId) throw new ApiError(401, 'Unauthorized')
      const { digest } = req.body as { digest: string }

      const state = await readHistoryState(linkStore, linkSealer, req.deviceId)
      if (!state) {
        countHistory('consume', 'missing')
        return res.json({ deleted: true, existed: false })
      }
      if (state.digest !== digest) {
        throw new ApiError(409, 'HISTORY_DIGEST_MISMATCH')
      }

      const key = deriveLinkHistoryObjectKey(env.backupKeySecret, req.deviceId)
      await deleteR2File(key)
      await burnHistory(linkStore, linkSealer, req.deviceId)

      countHistory('consume', 'ok')
      res.json({ deleted: true, existed: true })
    } catch (error) {
      countHistoryFailure('consume', error)
      next(error)
    }
  }
)

export default router
