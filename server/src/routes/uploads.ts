// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { Router, type Request, type Response } from 'express'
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
import {
  abortR2MultipartUpload,
  completeR2MultipartUpload,
  createR2MultipartUpload,
  getPresignedUploadPartUrl,
  getPresignedUploadUrl,
  getR2ObjectSha256,
  listR2MultipartParts
} from '../utils/r2.js'
import { generalLimiter, uploadLimiter } from '../middleware/rateLimiter.js'
import {
  BURNER_ATTACHMENT_RETENTION_SECONDS,
  MULTIPART_MAX_PARTS,
  MULTIPART_PART_SIZE_BYTES,
  buildObjectKey,
  clampFileRetentionSeconds,
  clampUploadUrlTtl,
  expectedMultipartPartSize,
  finalUploadDeleteAt,
  multipartPartCount,
  normalizeUploadFolder,
  objectKeyToken,
  pendingUploadDeleteAt,
  resolveUploadPolicy,
  signMultipartSession,
  validateUploadSize,
  verifyMultipartSession,
  verifyObjectKeyToken,
  type MultipartSession,
  type UploadFolder
} from '../utils/uploadLimits.js'
import {
  deleteObjectsAndForget,
  forgetUploadedObject,
  registerTransientObject,
  registerUploadedObject,
  setUploadedObjectDeleteAt,
  uploadedObjectExists,
  type UploadLedgerDb
} from '../utils/uploadsLedger.js'
import { reserveUploadBytes } from '../utils/uploadQuota.js'

const router: Router = Router()
const CHECKSUM_PATTERN = /^[0-9a-f]{64}$/
const db = prisma as unknown as UploadLedgerDb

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

function readChecksum(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const checksum = raw.toLowerCase()
  return CHECKSUM_PATTERN.test(checksum) ? checksum : null
}

function publicUrlFor(key: string): string {
  return `${env.r2PublicDomain}/${key}`
}

async function loadOwner(req: Request, res: Response): Promise<{ id: string } | null> {
  const user = await prisma.user.findUnique({
    where: { id: req.user!.id },
    select: { isVerified: true, deletionStartedAt: true }
  })
  if (!user?.isVerified) {
    res.status(403).json({
      error: 'SANDBOX_UPLOAD_RESTRICTION: Unverified users cannot upload files.'
    })
    return null
  }
  if (user.deletionStartedAt) {
    res.status(409).json({ error: 'ACCOUNT_DELETION_IN_PROGRESS' })
    return null
  }
  return { id: req.user!.id }
}

async function reserveQuota(res: Response, userId: string, bytes: number): Promise<boolean> {
  const verdict = await reserveUploadBytes(redisClient, userId, bytes)
  if (verdict === 'limited') {
    res.status(429).json({
      error: 'UPLOAD_BYTE_QUOTA_EXCEEDED: Too many upload bytes. Try again later.'
    })
    return false
  }
  if (verdict === 'unavailable') {
    console.warn('[uploads] quota store unavailable; allowing upload')
  }
  return true
}

async function verifyStoredChecksum(
  key: string,
  checksum: string
): Promise<'ok' | 'missing' | 'mismatch'> {
  const stored = await getR2ObjectSha256(key)
  if (!stored) return 'missing'
  if (stored.sha256 !== checksum) {
    await deleteObjectsAndForget(db, [key])
    return 'mismatch'
  }
  return 'ok'
}

async function loadBurnerRoom(
  rawRoomId: unknown,
  res: Response
): Promise<{ roomId: string } | null> {
  // Guests have no account, so a room the host registered is the only proof
  // that this is not a free file host; the per-IP limiter is the second guard.
  if (!isValidBurnerRoomId(rawRoomId)) {
    res.status(400).json({ error: 'BURNER_ROOM_REQUIRED' })
    return null
  }
  const roomId = rawRoomId
  if ((await redisClient.exists(burnerTerminatedKey(roomId))) === 1) {
    res.status(409).json({ error: 'BURNER_ROOM_TERMINATED' })
    return null
  }
  const host = await decodeBurnerHost(await redisClient.get(burnerHostKey(roomId)))
  if (!host) {
    res.status(404).json({ error: 'BURNER_ROOM_NOT_FOUND' })
    return null
  }
  return { roomId }
}

router.post('/presigned', requireAuth, uploadLimiter, async (req, res, next) => {
  let key: string | null = null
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

    const owner = await loadOwner(req, res)
    if (!owner) return

    // Ciphertext only: a named mime type would tell the server what the file is.
    if (fileType !== 'application/octet-stream') {
      return res.status(400).json({
        error:
          "Protocol violation: Only encrypted 'application/octet-stream' payloads are permitted."
      })
    }

    const targetFolder: UploadFolder = normalizeUploadFolder(folder)
    const policyFolder: UploadFolder = targetFolder === 'misc' ? 'attachments' : targetFolder
    const policy = resolveUploadPolicy(policyFolder)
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
    if (!(await reserveQuota(res, owner.id, sizeCheck.size))) return

    const urlTtl = clampUploadUrlTtl(body.urlTtl)
    const fileRetention = clampFileRetentionSeconds(body.fileRetention)
    const pendingDeleteAt = pendingUploadDeleteAt()
    key = buildObjectKey(targetFolder)

    // Ledger row first: the key carries no userId, so an unrecorded blob can
    // never be found again by account deletion or the dead-man switch.
    await registerUploadedObject(db, {
      ownerId: owner.id,
      objectKey: key,
      folder: targetFolder,
      deleteAt: pendingDeleteAt
    })

    // The deletion marker can flip after the check above; re-read it so purge
    // does not miss an object created in that window.
    const deletion = await prisma.user.findUnique({
      where: { id: owner.id },
      select: { deletionStartedAt: true }
    })
    if (!deletion || deletion.deletionStartedAt) {
      await forgetUploadedObject(db, key)
      key = null
      return res.status(409).json({ error: 'ACCOUNT_DELETION_IN_PROGRESS' })
    }

    const uploadUrl = await getPresignedUploadUrl(
      key,
      'application/octet-stream',
      urlTtl,
      sizeCheck.size,
      pendingDeleteAt
    )

    res.json({
      uploadUrl,
      key,
      keyToken: objectKeyToken(owner.id, key, env.jwtSecret),
      publicUrl: publicUrlFor(key),
      mode: 'single',
      fileRetention,
      pendingExpiresAt: pendingDeleteAt.toISOString()
    })
  } catch (error) {
    if (key) await forgetUploadedObject(db, key).catch(() => {})
    console.error('[PRESIGNED-URL-ERROR] Failed to generate URL')
    next(error)
  }
})

router.post('/burner-presigned', uploadLimiter, async (req, res, next) => {
  let key: string | null = null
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

    const room = await loadBurnerRoom(body.roomId, res)
    if (!room) return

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
    const deleteAt = new Date(Date.now() + fileRetention * 1000)
    key = buildObjectKey('burner')

    await registerTransientObject(db, { objectKey: key, folder: 'burner', deleteAt })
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
      keyToken: objectKeyToken(`burner:${room.roomId}`, key, env.jwtSecret),
      publicUrl: publicUrlFor(key),
      mode: 'single',
      pendingExpiresAt: deleteAt.toISOString()
    })
  } catch (error) {
    if (key) await forgetUploadedObject(db, key).catch(() => {})
    console.error('[PRESIGNED-URL-ERROR] Failed to generate Burner URL')
    next(error)
  }
})

router.post('/confirm', requireAuth, generalLimiter, async (req, res, next) => {
  try {
    if (!storageConfigured()) {
      return res.status(503).json({ error: 'STORAGE_NOT_CONFIGURED' })
    }
    const body = (req.body ?? {}) as {
      key?: unknown
      keyToken?: unknown
      checksum?: unknown
      fileRetention?: unknown
    }
    if (!verifyObjectKeyToken(req.user!.id, body.key, body.keyToken, env.jwtSecret)) {
      return res.status(403).json({ error: 'UPLOAD_FORBIDDEN' })
    }
    const key = body.key as string
    const checksum = readChecksum(body.checksum)
    if (!checksum) return res.status(400).json({ error: 'INVALID_CHECKSUM' })

    const verified = await verifyStoredChecksum(key, checksum)
    if (verified === 'missing') return res.status(404).json({ error: 'UPLOAD_NOT_FOUND' })
    if (verified === 'mismatch') {
      return res.status(422).json({ error: 'UPLOAD_CHECKSUM_MISMATCH' })
    }

    const deleteAt = finalUploadDeleteAt(clampFileRetentionSeconds(body.fileRetention))
    const updated = await setUploadedObjectDeleteAt(db, key, deleteAt)
    if (!updated) {
      await deleteObjectsAndForget(db, [key])
      return res.status(404).json({ error: 'UPLOAD_NOT_FOUND' })
    }
    res.json({ ok: true, key, deleteAt: deleteAt?.toISOString() ?? null })
  } catch (error) {
    console.error('[UPLOAD-CONFIRM-ERROR]', error)
    next(error)
  }
})

router.post('/burner-confirm', generalLimiter, async (req, res, next) => {
  try {
    if (!storageConfigured()) {
      return res.status(503).json({ error: 'STORAGE_NOT_CONFIGURED' })
    }
    const body = (req.body ?? {}) as {
      key?: unknown
      keyToken?: unknown
      checksum?: unknown
      roomId?: unknown
    }
    const room = await loadBurnerRoom(body.roomId, res)
    if (!room) return
    if (!verifyObjectKeyToken(`burner:${room.roomId}`, body.key, body.keyToken, env.jwtSecret)) {
      return res.status(403).json({ error: 'UPLOAD_FORBIDDEN' })
    }
    const key = body.key as string
    const checksum = readChecksum(body.checksum)
    if (!checksum) return res.status(400).json({ error: 'INVALID_CHECKSUM' })
    const verified = await verifyStoredChecksum(key, checksum)
    if (verified === 'missing') return res.status(404).json({ error: 'UPLOAD_NOT_FOUND' })
    if (verified === 'mismatch') {
      return res.status(422).json({ error: 'UPLOAD_CHECKSUM_MISMATCH' })
    }
    if (!(await uploadedObjectExists(db, key))) {
      await deleteObjectsAndForget(db, [key])
      return res.status(404).json({ error: 'UPLOAD_NOT_FOUND' })
    }
    res.json({ ok: true, key })
  } catch (error) {
    console.error('[BURNER-UPLOAD-CONFIRM-ERROR]', error)
    next(error)
  }
})

router.post('/multipart', requireAuth, uploadLimiter, async (req, res, next) => {
  let key: string | null = null
  let uploadId: string | null = null
  try {
    if (!storageConfigured()) {
      return res.status(503).json({ error: 'STORAGE_NOT_CONFIGURED' })
    }
    const body = (req.body ?? {}) as {
      fileType?: string
      folder?: string
      fileSize?: unknown
      fileRetention?: unknown
      checksum?: unknown
    }
    const { fileType, folder } = body
    if (!fileType || !folder) {
      return res.status(400).json({ error: 'Missing required fields: fileType or folder' })
    }
    const owner = await loadOwner(req, res)
    if (!owner) return
    if (fileType !== 'application/octet-stream') {
      return res.status(400).json({
        error:
          "Protocol violation: Only encrypted 'application/octet-stream' payloads are permitted."
      })
    }
    const checksum = readChecksum(body.checksum)
    if (!checksum) return res.status(400).json({ error: 'INVALID_CHECKSUM' })

    const targetFolder: UploadFolder = normalizeUploadFolder(folder)
    const policyFolder: UploadFolder = targetFolder === 'misc' ? 'attachments' : targetFolder
    const policy = resolveUploadPolicy(policyFolder)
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
    const partSize = MULTIPART_PART_SIZE_BYTES
    if (sizeCheck.size > partSize * MULTIPART_MAX_PARTS) {
      return res.status(400).json({ error: 'FILE_TOO_LARGE' })
    }
    if (!(await reserveQuota(res, owner.id, sizeCheck.size))) return

    const fileRetention = clampFileRetentionSeconds(body.fileRetention)
    const pendingDeleteAt = pendingUploadDeleteAt()
    key = buildObjectKey(targetFolder)
    await registerUploadedObject(db, {
      ownerId: owner.id,
      objectKey: key,
      folder: targetFolder,
      deleteAt: pendingDeleteAt
    })

    const deletion = await prisma.user.findUnique({
      where: { id: owner.id },
      select: { deletionStartedAt: true }
    })
    if (!deletion || deletion.deletionStartedAt) {
      await forgetUploadedObject(db, key)
      key = null
      return res.status(409).json({ error: 'ACCOUNT_DELETION_IN_PROGRESS' })
    }

    uploadId = await createR2MultipartUpload(key, 'application/octet-stream', pendingDeleteAt)
    const session: MultipartSession = {
      ownerId: owner.id,
      key,
      uploadId,
      fileSize: sizeCheck.size,
      partSize,
      checksum,
      fileRetention,
      folder: targetFolder
    }
    res.json({
      key,
      keyToken: objectKeyToken(owner.id, key, env.jwtSecret),
      publicUrl: publicUrlFor(key),
      token: signMultipartSession(session, env.jwtSecret),
      partSize,
      partCount: multipartPartCount(sizeCheck.size, partSize),
      fileSize: sizeCheck.size,
      mode: 'multipart'
    })
  } catch (error) {
    if (uploadId && key) await abortR2MultipartUpload(key, uploadId).catch(() => {})
    if (key) await forgetUploadedObject(db, key).catch(() => {})
    console.error('[MULTIPART-CREATE-ERROR]', error)
    next(error)
  }
})

router.post('/burner-multipart', uploadLimiter, async (req, res, next) => {
  let key: string | null = null
  let uploadId: string | null = null
  try {
    if (!storageConfigured()) {
      return res.status(503).json({ error: 'STORAGE_NOT_CONFIGURED' })
    }
    const body = (req.body ?? {}) as {
      fileType?: string
      folder?: string
      fileSize?: unknown
      fileRetention?: unknown
      checksum?: unknown
      roomId?: unknown
    }
    const { fileType, folder } = body
    if (!fileType || folder !== 'attachments') {
      return res.status(400).json({ error: 'Missing required fields or invalid folder for burner' })
    }
    const room = await loadBurnerRoom(body.roomId, res)
    if (!room) return
    if (fileType !== 'application/octet-stream') {
      return res.status(400).json({
        error:
          "Protocol violation: Only encrypted 'application/octet-stream' payloads are permitted."
      })
    }
    const checksum = readChecksum(body.checksum)
    if (!checksum) return res.status(400).json({ error: 'INVALID_CHECKSUM' })
    const sizeCheck = validateUploadSize(body.fileSize, resolveUploadPolicy('burner'))
    if (!sizeCheck.ok) {
      return res
        .status(400)
        .json(
          uploadSizeError(sizeCheck, `Payload too large. Maximum size is ${sizeCheck.maxMB}MB.`)
        )
    }
    const partSize = MULTIPART_PART_SIZE_BYTES
    const requestedRetention = clampFileRetentionSeconds(body.fileRetention)
    const fileRetention =
      requestedRetention > 0 ? requestedRetention : BURNER_ATTACHMENT_RETENTION_SECONDS
    const deleteAt = new Date(Date.now() + fileRetention * 1000)
    key = buildObjectKey('burner')
    await registerTransientObject(db, { objectKey: key, folder: 'burner', deleteAt })
    uploadId = await createR2MultipartUpload(key, 'application/octet-stream', deleteAt)
    const session: MultipartSession = {
      burnerRoomId: room.roomId,
      key,
      uploadId,
      fileSize: sizeCheck.size,
      partSize,
      checksum,
      fileRetention,
      folder: 'burner'
    }
    res.json({
      key,
      keyToken: objectKeyToken(`burner:${room.roomId}`, key, env.jwtSecret),
      publicUrl: publicUrlFor(key),
      token: signMultipartSession(session, env.jwtSecret),
      partSize,
      partCount: multipartPartCount(sizeCheck.size, partSize),
      fileSize: sizeCheck.size,
      mode: 'multipart'
    })
  } catch (error) {
    if (uploadId && key) await abortR2MultipartUpload(key, uploadId).catch(() => {})
    if (key) await forgetUploadedObject(db, key).catch(() => {})
    console.error('[BURNER-MULTIPART-CREATE-ERROR]', error)
    next(error)
  }
})

type MultipartScope = 'owner' | 'burner'

async function resolveMultipartSession(
  req: Request,
  res: Response,
  scope: MultipartScope
): Promise<MultipartSession | null> {
  const body = (req.body ?? {}) as { token?: unknown }
  const session = verifyMultipartSession(body.token, env.jwtSecret)
  if (!session) {
    res.status(403).json({ error: 'UPLOAD_FORBIDDEN' })
    return null
  }
  if (scope === 'owner') {
    if (!session.ownerId || session.ownerId !== req.user?.id) {
      res.status(403).json({ error: 'UPLOAD_FORBIDDEN' })
      return null
    }
    return session
  }
  if (!session.burnerRoomId) {
    res.status(403).json({ error: 'UPLOAD_FORBIDDEN' })
    return null
  }
  if ((await redisClient.exists(burnerTerminatedKey(session.burnerRoomId))) === 1) {
    res.status(409).json({ error: 'BURNER_ROOM_TERMINATED' })
    return null
  }
  return session
}

async function handlePartUrl(
  req: Request,
  res: Response,
  next: (error?: unknown) => void,
  scope: MultipartScope
): Promise<void> {
  try {
    if (!storageConfigured()) {
      res.status(503).json({ error: 'STORAGE_NOT_CONFIGURED' })
      return
    }
    const session = await resolveMultipartSession(req, res, scope)
    if (!session) return
    const body = (req.body ?? {}) as { partNumber?: unknown }
    const partNumber = body.partNumber
    if (typeof partNumber !== 'number' || !Number.isInteger(partNumber)) {
      res.status(400).json({ error: 'INVALID_PART_NUMBER' })
      return
    }
    const expectedSize = expectedMultipartPartSize(session.fileSize, session.partSize, partNumber)
    if (expectedSize === null) {
      res.status(400).json({ error: 'INVALID_PART_NUMBER' })
      return
    }
    const uploadUrl = await getPresignedUploadPartUrl(
      session.key,
      session.uploadId,
      partNumber,
      clampUploadUrlTtl(undefined, 300),
      expectedSize
    )
    res.json({ uploadUrl, partNumber, partSize: expectedSize })
  } catch (error) {
    console.error('[MULTIPART-PART-URL-ERROR]', error)
    next(error)
  }
}

async function handleComplete(
  req: Request,
  res: Response,
  next: (error?: unknown) => void,
  scope: MultipartScope
): Promise<void> {
  try {
    if (!storageConfigured()) {
      res.status(503).json({ error: 'STORAGE_NOT_CONFIGURED' })
      return
    }
    const session = await resolveMultipartSession(req, res, scope)
    if (!session) return
    const count = multipartPartCount(session.fileSize, session.partSize)
    let uploaded
    try {
      uploaded = await listR2MultipartParts(session.key, session.uploadId)
    } catch (error) {
      // A retried Complete after a lost response has no multipart session left.
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata
        ?.httpStatusCode
      const name = (error as { name?: string }).name
      if (status !== 404 && name !== 'NoSuchUpload' && name !== 'NotFound') throw error
      const stored = await getR2ObjectSha256(session.key).catch(() => null)
      if (stored && stored.size === session.fileSize && stored.sha256 === session.checksum) {
        const deleteAt = finalUploadDeleteAt(session.fileRetention)
        const updated = await setUploadedObjectDeleteAt(db, session.key, deleteAt)
        if (updated) {
          res.json({
            ok: true,
            key: session.key,
            publicUrl: publicUrlFor(session.key),
            deleteAt: deleteAt?.toISOString() ?? null
          })
          return
        }
      }
      await deleteObjectsAndForget(db, [session.key]).catch(() => {})
      res.status(404).json({ error: 'UPLOAD_NOT_FOUND' })
      return
    }
    const byNumber = new Map(uploaded.map((part) => [part.PartNumber, part]))
    const parts: Array<{ PartNumber: number; ETag: string }> = []
    const missingParts: number[] = []
    for (let partNumber = 1; partNumber <= count; partNumber += 1) {
      const expectedSize = expectedMultipartPartSize(session.fileSize, session.partSize, partNumber)
      const part = byNumber.get(partNumber)
      if (
        !part ||
        expectedSize === null ||
        part.Size !== expectedSize ||
        typeof part.ETag !== 'string'
      ) {
        missingParts.push(partNumber)
      } else {
        parts.push({ PartNumber: partNumber, ETag: part.ETag })
      }
    }
    if (missingParts.length > 0) {
      res.status(409).json({ error: 'UPLOAD_INCOMPLETE', missingParts })
      return
    }
    await completeR2MultipartUpload(session.key, session.uploadId, parts)
    const stored = await getR2ObjectSha256(session.key)
    if (!stored || stored.size !== session.fileSize || stored.sha256 !== session.checksum) {
      await deleteObjectsAndForget(db, [session.key])
      res.status(422).json({ error: 'UPLOAD_CHECKSUM_MISMATCH' })
      return
    }
    const deleteAt = finalUploadDeleteAt(session.fileRetention)
    const updated = await setUploadedObjectDeleteAt(db, session.key, deleteAt)
    if (!updated) {
      await deleteObjectsAndForget(db, [session.key])
      res.status(404).json({ error: 'UPLOAD_NOT_FOUND' })
      return
    }
    res.json({
      ok: true,
      key: session.key,
      publicUrl: publicUrlFor(session.key),
      deleteAt: deleteAt?.toISOString() ?? null
    })
  } catch (error) {
    console.error('[MULTIPART-COMPLETE-ERROR]', error)
    next(error)
  }
}

async function handleAbort(
  req: Request,
  res: Response,
  next: (error?: unknown) => void,
  scope: MultipartScope
): Promise<void> {
  try {
    const session = await resolveMultipartSession(req, res, scope)
    if (!session) return
    await abortR2MultipartUpload(session.key, session.uploadId).catch(() => {})
    await forgetUploadedObject(db, session.key)
    res.json({ ok: true })
  } catch (error) {
    console.error('[MULTIPART-ABORT-ERROR]', error)
    next(error)
  }
}

async function handleStatus(
  req: Request,
  res: Response,
  next: (error?: unknown) => void,
  scope: MultipartScope
): Promise<void> {
  try {
    const session = await resolveMultipartSession(req, res, scope)
    if (!session) return
    const uploaded = await listR2MultipartParts(session.key, session.uploadId)
    res.json({
      parts: uploaded.map((part) => ({ partNumber: part.PartNumber, size: part.Size ?? null }))
    })
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
    const name = (error as { name?: string }).name
    if (status === 404 || name === 'NoSuchUpload') {
      res.status(404).json({ error: 'UPLOAD_NOT_FOUND' })
      return
    }
    console.error('[MULTIPART-STATUS-ERROR]', error)
    next(error)
  }
}

router.post('/multipart/part-url', requireAuth, generalLimiter, (req, res, next) => {
  void handlePartUrl(req, res, next, 'owner')
})
router.post('/burner-multipart/part-url', generalLimiter, (req, res, next) => {
  void handlePartUrl(req, res, next, 'burner')
})
router.post('/multipart/complete', requireAuth, generalLimiter, (req, res, next) => {
  void handleComplete(req, res, next, 'owner')
})
router.post('/burner-multipart/complete', generalLimiter, (req, res, next) => {
  void handleComplete(req, res, next, 'burner')
})
router.post('/multipart/abort', requireAuth, generalLimiter, (req, res, next) => {
  void handleAbort(req, res, next, 'owner')
})
router.post('/burner-multipart/abort', generalLimiter, (req, res, next) => {
  void handleAbort(req, res, next, 'burner')
})
router.post('/multipart/status', requireAuth, generalLimiter, (req, res, next) => {
  void handleStatus(req, res, next, 'owner')
})
router.post('/burner-multipart/status', generalLimiter, (req, res, next) => {
  void handleStatus(req, res, next, 'burner')
})

router.post('/delete', requireAuth, generalLimiter, async (req, res, next) => {
  try {
    if (!storageConfigured()) {
      return res.status(503).json({ error: 'STORAGE_NOT_CONFIGURED' })
    }
    const body = (req.body ?? {}) as { key?: unknown; keyToken?: unknown }
    if (!verifyObjectKeyToken(req.user!.id, body.key, body.keyToken, env.jwtSecret)) {
      return res.status(403).json({ error: 'UPLOAD_FORBIDDEN' })
    }
    await deleteObjectsAndForget(db, [body.key as string])
    res.json({ ok: true })
  } catch (error) {
    console.error('[UPLOAD-DELETE-ERROR]', error)
    next(error)
  }
})

export default router
