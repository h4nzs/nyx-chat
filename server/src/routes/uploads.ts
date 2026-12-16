// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { Router } from 'express'
import { prisma } from '../lib/prisma.js'
import { requireAuth } from '../middleware/auth.js'
import { redisClient } from '../lib/redis.js'
import { env } from '../config.js'
import {
  burnerHostKey,
  burnerTerminatedKey,
  decodeBurnerHost,
  isValidBurnerRoomId
} from '../utils/burnerRooms.js'
import { getPresignedUploadUrl } from '../utils/r2.js'
import { uploadLimiter } from '../middleware/rateLimiter.js'
import {
  BURNER_ATTACHMENT_RETENTION_SECONDS,
  buildObjectKey,
  clampFileRetentionSeconds,
  clampUploadUrlTtl,
  objectKeyToken,
  resolveUploadPolicy,
  validateUploadSize,
  type UploadFolder
} from '../utils/uploadLimits.js'
import {
  registerTransientObject,
  registerUploadedObject,
  type UploadLedgerDb
} from '../utils/uploadsLedger.js'

const router: Router = Router()

const storageConfigured = (): boolean =>
  Boolean(env.r2AccountId && env.r2AccessKeyId && env.r2SecretAccessKey && env.r2BucketName)

function uploadSizeError(
  sizeCheck: { error?: 'FILE_SIZE_REQUIRED' | 'FILE_TOO_LARGE'; maxMB: number },
  tooLarge: string
): { error: string; code: string; maxMB: number } {
  return {
    error:
      sizeCheck.error === 'FILE_SIZE_REQUIRED'
        ? 'FILE_SIZE_REQUIRED: send fileSize (bytes) so the server can pin the upload size.'
        : tooLarge,
    code: String(sizeCheck.error),
    maxMB: sizeCheck.maxMB
  }
}

router.post('/presigned', requireAuth, uploadLimiter, async (req, res, next) => {
  try {
    if (!storageConfigured()) {
      return res.status(503).json({ error: 'STORAGE_NOT_CONFIGURED' })
    }

    const body = (req.body ?? {}) as {
      fileType?: string
      folder?: string
      fileSize?: unknown
      urlTtl?: unknown
      fileRetention?: unknown
    }
    const { fileType, folder } = body

    if (!fileType || !folder) {
      return res.status(400).json({ error: 'Missing required fields: fileType or folder' })
    }

    const user = await prisma.user.findUnique({
      where: { id: req.user!.id },
      select: { isVerified: true, deletionStartedAt: true }
    })
    if (!user?.isVerified) {
      return res
        .status(403)
        .json({ error: 'SANDBOX_UPLOAD_RESTRICTION: Unverified users cannot upload files.' })
    }
    if (user.deletionStartedAt) {
      return res.status(409).json({ error: 'ACCOUNT_DELETION_IN_PROGRESS' })
    }

    const targetFolder: UploadFolder =
      folder === 'avatars' || folder === 'attachments' || folder === 'groups' ? folder : 'misc'

    // Ciphertext only: a named mime type would tell the server what the file is.
    if (fileType !== 'application/octet-stream') {
      return res.status(400).json({
        error:
          "Protocol violation: Only encrypted 'application/octet-stream' payloads are permitted."
      })
    }

    const policy = resolveUploadPolicy(
      targetFolder === 'avatars' || targetFolder === 'groups' ? targetFolder : 'attachments'
    )
    const sizeCheck = validateUploadSize(body.fileSize, policy)
    if (!sizeCheck.ok) {
      return res
        .status(400)
        .json(
          uploadSizeError(
            sizeCheck,
            `Payload too large. Maximum size for ${targetFolder} is ${sizeCheck.maxMB}MB.`
          )
        )
    }

    const urlTtl = clampUploadUrlTtl(body.urlTtl)

    let deleteAt: Date | undefined
    const fileRetention = clampFileRetentionSeconds(body.fileRetention)

    if (fileRetention > 0) {
      deleteAt = new Date()
      deleteAt.setSeconds(deleteAt.getSeconds() + fileRetention)
    }

    const key = buildObjectKey(targetFolder)

    // Ledger row first: the key carries no userId, so an unrecorded blob can
    // never be found again by account deletion or the dead-man switch.
    await registerUploadedObject(prisma as unknown as UploadLedgerDb, {
      ownerId: req.user!.id,
      objectKey: key,
      folder: targetFolder,
      deleteAt
    })

    // The deletion marker can flip after the check above; re-read it so purge
    // does not miss an object created in that window.
    const deletion = await prisma.user.findUnique({
      where: { id: req.user!.id },
      select: { deletionStartedAt: true }
    })
    if (!deletion || deletion.deletionStartedAt) {
      await prisma.uploadedObject.deleteMany({ where: { objectKey: key } })
      return res.status(409).json({ error: 'ACCOUNT_DELETION_IN_PROGRESS' })
    }

    const uploadUrl = await getPresignedUploadUrl(
      key,
      'application/octet-stream',
      urlTtl,
      sizeCheck.size,
      deleteAt
    )

    res.json({
      uploadUrl,
      key,
      keyToken: objectKeyToken(req.user!.id, key, env.jwtSecret),
      publicUrl: `${env.r2PublicDomain}/${key}`
    })
  } catch (error) {
    console.error('[PRESIGNED-URL-ERROR] Failed to generate URL')
    next(error)
  }
})

router.post('/burner-presigned', uploadLimiter, async (req, res, next) => {
  try {
    if (!storageConfigured()) {
      return res.status(503).json({ error: 'STORAGE_NOT_CONFIGURED' })
    }

    const body = (req.body ?? {}) as {
      fileType?: string
      folder?: string
      fileSize?: unknown
      fileRetention?: unknown
      roomId?: unknown
    }
    const { fileType, folder } = body

    if (!fileType || folder !== 'attachments') {
      return res.status(400).json({ error: 'Missing required fields or invalid folder for burner' })
    }

    // Guests have no account, so a room the host registered is the only proof
    // that this is not a free file host; the per-IP limiter is the second guard.
    const roomId = body.roomId
    if (!isValidBurnerRoomId(roomId)) {
      return res.status(400).json({ error: 'BURNER_ROOM_REQUIRED' })
    }
    if ((await redisClient.exists(burnerTerminatedKey(roomId))) === 1) {
      return res.status(409).json({ error: 'BURNER_ROOM_TERMINATED' })
    }
    const host = await decodeBurnerHost(await redisClient.get(burnerHostKey(roomId)))
    if (!host) {
      return res.status(404).json({ error: 'BURNER_ROOM_NOT_FOUND' })
    }

    if (fileType !== 'application/octet-stream') {
      return res.status(400).json({
        error:
          "Protocol violation: Only encrypted 'application/octet-stream' payloads are permitted."
      })
    }

    const sizeCheck = validateUploadSize(body.fileSize, resolveUploadPolicy('burner'))
    if (!sizeCheck.ok) {
      return res
        .status(400)
        .json(
          uploadSizeError(sizeCheck, `Payload too large. Maximum size is ${sizeCheck.maxMB}MB.`)
        )
    }

    const requestedRetention = clampFileRetentionSeconds(body.fileRetention)
    const fileRetention =
      requestedRetention > 0 ? requestedRetention : BURNER_ATTACHMENT_RETENTION_SECONDS
    const deleteAt = new Date()
    deleteAt.setSeconds(deleteAt.getSeconds() + fileRetention)

    const key = buildObjectKey('burner')
    await registerTransientObject(prisma as unknown as UploadLedgerDb, {
      objectKey: key,
      folder: 'burner',
      deleteAt
    })
    const uploadUrl = await getPresignedUploadUrl(
      key,
      'application/octet-stream',
      clampUploadUrlTtl(300),
      sizeCheck.size,
      deleteAt
    )

    res.json({
      uploadUrl,
      key,
      publicUrl: `${env.r2PublicDomain}/${key}`
    })
  } catch (error) {
    console.error('[PRESIGNED-URL-ERROR] Failed to generate Burner URL')
    next(error)
  }
})

export default router
