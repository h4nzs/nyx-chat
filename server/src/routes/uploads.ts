import { Router } from 'express'
import { prisma } from '../lib/prisma.js'
import { requireAuth } from '../middleware/auth.js'
import { redisClient } from '../lib/redis.js'
import { env } from '../config.js'
// [AUDIT 2026-12-12] Burner uploads need a live host-created room, not just an
// open endpoint.
import {
  burnerHostKey,
  burnerTerminatedKey,
  decodeBurnerHost,
  isValidBurnerRoomId,
} from '../utils/burnerRooms.js'
import { getPresignedUploadUrl } from '../utils/r2.js' 
import { uploadLimiter } from '../middleware/rateLimiter.js'
// [AUDIT 2026-10-24] Size limit set by the server (and pinned in the presign).
import {
  BURNER_ATTACHMENT_RETENTION_SECONDS,
  buildObjectKey,
  clampFileRetentionSeconds,
  clampUploadUrlTtl,
  objectKeyToken,
  resolveUploadPolicy,
  validateUploadSize,
  type UploadFolder,
} from '../utils/uploadLimits.js'
// [AUDIT media purge] Record object ownership (random key without a userId).
import {
  registerTransientObject,
  registerUploadedObject,
  type UploadLedgerDb,
} from '../utils/uploadsLedger.js'

const router: Router = Router()

// Presigning without R2 credentials only produces a confusing 500 (and in
// CI/e2e makes an upload failure look like a client bug). Answer explicitly so
// client and ops know the file feature is simply not configured yet.
const storageConfigured = (): boolean =>
  Boolean(env.r2AccountId && env.r2AccessKeyId && env.r2SecretAccessKey && env.r2BucketName)

/**
 * One response for a rejected upload size.
 *
 * Both upload routes answer the same shape, and the client reads `code` and
 * `maxMB`; two hand-written copies drift apart on the first wording change.
 */
function uploadSizeError(
  sizeCheck: { error?: 'FILE_SIZE_REQUIRED' | 'FILE_TOO_LARGE'; maxMB: number },
  tooLarge: string,
): { error: string; code: string; maxMB: number } {
  return {
    error: sizeCheck.error === 'FILE_SIZE_REQUIRED'
      ? 'FILE_SIZE_REQUIRED: send fileSize (bytes) so the server can pin the upload size.'
      : tooLarge,
    code: String(sizeCheck.error),
    maxMB: sizeCheck.maxMB,
  };
}

// === 0. GENERATE PRESIGNED URL ===
router.post('/presigned', requireAuth, uploadLimiter, async (req, res, next) => {
  try {
    if (!storageConfigured()) {
      return res.status(503).json({ error: 'STORAGE_NOT_CONFIGURED' })
    }

    // [PRIVACY 2026-12-01] `fileName` is no longer requested: the server never
    // used it (the object key is random) and the real name only leaks metadata.
    // The old field stays ignored when an old client still sends it.
    // [AUDIT 2026-12-08] Express 5 leaves `req.body` undefined when no JSON body
    // was sent; destructuring it threw a TypeError and answered 500 instead of
    // the 400 that a missing field deserves.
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

    // [FIX] Check the account's verification status
    const user = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { isVerified: true, subscriptionTier: true, deletionStartedAt: true } });
    if (!user?.isVerified) {
        return res.status(403).json({ error: 'SANDBOX_UPLOAD_RESTRICTION: Unverified users cannot upload files.' });
    }
    if (user.deletionStartedAt) {
        return res.status(409).json({ error: 'ACCOUNT_DELETION_IN_PROGRESS' });
    }

    const targetFolder: UploadFolder =
      folder === 'avatars' || folder === 'attachments' || folder === 'groups' ? folder : 'misc'

    // ZERO-KNOWLEDGE PROTOCOL ENFORCEMENT
    // The server must only accept encrypted binary blobs. 
    // Allowing specific mime-types leaks metadata about the communication patterns.
    if (fileType !== 'application/octet-stream') {
      return res.status(400).json({ error: "Protocol violation: Only encrypted 'application/octet-stream' payloads are permitted." })
    }

    // [AUDIT 2026-10-24] The server sets the size and signs it
    // (`ContentLength` → `X-Amz-SignedHeaders`), so R2 rejects a body larger or
    // smaller than approved. `fileSize` is now REQUIRED: without a number from
    // the client there is nothing to pin — and an unbounded presign is exactly
    // the hole this change closes.
    const policy = resolveUploadPolicy(
      targetFolder === 'avatars' || targetFolder === 'groups' ? targetFolder : 'attachments',
      user.subscriptionTier
    );
    const sizeCheck = validateUploadSize(body.fileSize, policy);
    if (!sizeCheck.ok) {
      return res.status(400).json(
        uploadSizeError(sizeCheck, `Payload too large. Maximum size for ${targetFolder} is ${sizeCheck.maxMB}MB.`)
      );
    }

    // urlTtl: How long the UPLOAD LINK works (default 5 mins)
    // [AUDIT F-06] clamped: a client must not ask for a year-long URL.
    const urlTtl = clampUploadUrlTtl(body.urlTtl);

    // fileRetention: How long the FILE lives before expiration (optional, seconds)
    // Used for Disappearing Messages or temporary transfers
    // [AUDIT F-06] capped at 30 days.
    let deleteAt: Date | undefined;
    const fileRetention = clampFileRetentionSeconds(body.fileRetention);

    if (fileRetention > 0) {
      deleteAt = new Date();
      deleteAt.setSeconds(deleteAt.getSeconds() + fileRetention);
    }

    // [docs/43 §43.16.2 T2] Random key without userId or extension: one leaked
    // attachment does not link every file to an account, and only the client
    // knows the media type. Ownership is proved by an HMAC token, not the key
    // shape.
    const key = buildObjectKey(targetFolder)

    // [AUDIT media purge] Without this row, account deletion / the dead-man
    // switch has no way to find this blob (the key carries no userId). Failed
    // ledger write = do not issue the URL: an ownerless object lives forever in
    // the bucket.
    await registerUploadedObject(prisma as unknown as UploadLedgerDb, {
      ownerId: req.user!.id,
      objectKey: key,
      folder: targetFolder,
      deleteAt,
    })

    // [AUDIT account-delete race] The marker can be set AFTER the check at the
    // start of the request. Read it again after the ledger row is written; if
    // the account is being deleted, drop that row so purge does not miss the new
    // object.
    const deletion = await prisma.user.findUnique({
      where: { id: req.user!.id },
      select: { deletionStartedAt: true },
    });
    if (!deletion || deletion.deletionStartedAt) {
      await prisma.uploadedObject.deleteMany({ where: { objectKey: key } });
      return res.status(409).json({ error: 'ACCOUNT_DELETION_IN_PROGRESS' });
    }

    // [FIX] Force Content-Type to octet-stream because file is ENCRYPTED
    // We pass both urlTtl (link expiry) and deleteAt (file metadata expiry)
    const uploadUrl = await getPresignedUploadUrl(key, 'application/octet-stream', urlTtl, sizeCheck.size, deleteAt)

    // Safe logging - do not log filename
    // console.log(`[Upload] Presigned URL generated for user ${req.user!.id}`);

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

// === 0.1 BURNER CHAT PRESIGNED URL (LIVE ROOM REQUIRED) ===
//
// Guests have no account, so this route cannot require auth. It does require a
// room that a host created through `POST /api/burner/rooms` (which IS
// authenticated), plus the per-IP limiter: without the room check anyone could
// mint signed 50 MB upload URLs and fill the bucket from a botnet.
router.post('/burner-presigned', uploadLimiter, async (req, res, next) => {
  try {
    if (!storageConfigured()) {
      return res.status(503).json({ error: 'STORAGE_NOT_CONFIGURED' })
    }

    // [PRIVACY 2026-12-01] The burner path does not ask for a filename either.
    // [AUDIT 2026-12-08] Same Express 5 guard as the authenticated route: no
    // JSON body must give 400, not a TypeError turned 500.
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

    // Only a room the host registered may receive burner uploads: the room id is
    // the proof that this is a burner conversation and not a free file host.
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
      return res.status(400).json({ error: "Protocol violation: Only encrypted 'application/octet-stream' payloads are permitted." })
    }

    // [AUDIT 2026-10-24] Like the authenticated path: the client number becomes
    // the signed `ContentLength`, so R2 enforces the 50 MB cap instead of the
    // body being trusted.
    const sizeCheck = validateUploadSize(body.fileSize, resolveUploadPolicy('burner', null));
    if (!sizeCheck.ok) {
      return res.status(400).json(
        uploadSizeError(sizeCheck, `Payload too large. Maximum size is ${sizeCheck.maxMB}MB.`)
      );
    }

    // [AUDIT F-06] burner retention is capped too (the URL TTL stays 5 minutes).
    // A burner has no owning account, so the default retention must be positive:
    // a burner host room lives 7 days. Without this a burner attachment is never
    // removed by the ledger or lifecycle.
    const requestedRetention = clampFileRetentionSeconds(body.fileRetention);
    const fileRetention = requestedRetention > 0
      ? requestedRetention
      : BURNER_ATTACHMENT_RETENTION_SECONDS;
    const deleteAt = new Date();
    deleteAt.setSeconds(deleteAt.getSeconds() + fileRetention);

    // [docs/43 §43.16.2 T2] random, no extension; the client has no delete in
    // the burner path, so no ownership token is needed. A transient ledger row
    // is still written so cleanup can delete the blob after retention instead of
    // relying on the bucket lifecycle.
    const key = buildObjectKey('burner')
    await registerTransientObject(prisma as unknown as UploadLedgerDb, {
      objectKey: key,
      folder: 'burner',
      deleteAt,
    })
    const uploadUrl = await getPresignedUploadUrl(key, 'application/octet-stream', clampUploadUrlTtl(300), sizeCheck.size, deleteAt)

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

// [PRIVACY 2026-12-01] User and group avatars are E2E encrypted: the client
// uploads a sanitized ciphertext blob to `avatars/` or `groups/` and keeps the
// file key inside the encrypted profile / encrypted group metadata. The server
// never receives a readable avatar, so old-object garbage collection stays
// client/bucket-lifecycle responsibility.

// [AUDIT 2026-10-24] Route `POST /groups/:id/avatar` REMOVED: this router has no
// multer, so `req.file` was always undefined, the handler only returned the
// client-supplied `fileUrl` without writing anything, and group avatars now go
// through `PUT /api/conversations/:id/details`. It only spent the user's
// `uploadLimiter` quota (20/hour).

export default router
