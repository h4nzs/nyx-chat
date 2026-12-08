import { Router } from 'express'
import { prisma } from '../lib/prisma.js'
import { requireAuth } from '../middleware/auth.js'
import { env } from '../config.js'
import { getPresignedUploadUrl } from '../utils/r2.js' 
import { uploadLimiter } from '../middleware/rateLimiter.js'
// [AUDIT 2026-10-24] Batas ukuran ditetapkan server (dan dikunci di presign).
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
// [AUDIT media purge] Catat kepemilikan objek (key acak tanpa userId).
import {
  registerTransientObject,
  registerUploadedObject,
  type UploadLedgerDb,
} from '../utils/uploadsLedger.js'

const router: Router = Router()

// Presigning tanpa kredensial R2 hanya menghasilkan 500 yang membingungkan
// (dan di CI/e2e membuat kegagalan upload tampak seperti bug klien). Jawab
// eksplisit agar klien/ops tahu fitur file memang belum dikonfigurasi.
const storageConfigured = (): boolean =>
  Boolean(env.r2AccountId && env.r2AccessKeyId && env.r2SecretAccessKey && env.r2BucketName)

// === 0. GENERATE PRESIGNED URL ===
router.post('/presigned', requireAuth, uploadLimiter, async (req, res, next) => {
  try {
    if (!storageConfigured()) {
      return res.status(503).json({ error: 'STORAGE_NOT_CONFIGURED' })
    }

    // [PRIVACY 2026-12-01] `fileName` tidak lagi diminta: server tidak pernah
    // memakainya (key objek acak), dan nama asli hanya membocorkan metadata.
    // Field lama tetap diabaikan bila klien lama masih mengirimnya.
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

    // [FIX] Cek status verifikasi pengguna
    const user = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { isVerified: true, subscriptionTier: true, deletionStartedAt: true } });
    if (!user?.isVerified) {
        return res.status(403).json({ error: 'SANDBOX_UPLOAD_RESTRICTION: Unverified users cannot upload files.' });
    }
    if (user.deletionStartedAt) {
        return res.status(409).json({ error: 'ACCOUNT_DELETION_IN_PROGRESS' });
    }

    const allowedFolders = ['avatars', 'attachments', 'groups'] as const
    const targetFolder: UploadFolder =
      folder === 'avatars' || folder === 'attachments' || folder === 'groups' ? folder : 'misc'

    // ZERO-KNOWLEDGE PROTOCOL ENFORCEMENT
    // The server must only accept encrypted binary blobs. 
    // Allowing specific mime-types leaks metadata about the communication patterns.
    if (fileType !== 'application/octet-stream') {
      return res.status(400).json({ error: "Protocol violation: Only encrypted 'application/octet-stream' payloads are permitted." })
    }

    // [AUDIT 2026-10-24] Ukuran ditetapkan server dan ikut ditandatangani
    // (`ContentLength` → `X-Amz-SignedHeaders`), sehingga R2 menolak body yang
    // lebih besar/kecil dari yang disetujui. `fileSize` kini WAJIB: tanpa angka
    // dari klien tidak ada yang bisa dikunci — dan presign tanpa batas adalah
    // lubang yang sedang ditutup ini.
    const policy = resolveUploadPolicy(
      targetFolder === 'avatars' || targetFolder === 'groups' ? targetFolder : 'attachments',
      user.subscriptionTier
    );
    const sizeCheck = validateUploadSize(body.fileSize, policy);
    if (!sizeCheck.ok) {
      return res.status(400).json({
        error: sizeCheck.error === 'FILE_SIZE_REQUIRED'
          ? 'FILE_SIZE_REQUIRED: fileSize (byte) wajib dikirim agar server bisa mengunci ukuran upload.'
          : `Payload too large. Maximum size for ${targetFolder} is ${sizeCheck.maxMB}MB.`,
        code: sizeCheck.error,
        maxMB: sizeCheck.maxMB
      });
    }

    // urlTtl: How long the UPLOAD LINK works (default 5 mins)
    // [AUDIT F-06] di-clamp: klien tidak boleh meminta URL berumur setahun.
    const urlTtl = clampUploadUrlTtl(body.urlTtl);

    // fileRetention: How long the FILE lives before expiration (optional, seconds)
    // Used for Disappearing Messages or temporary transfers
    // [AUDIT F-06] dibatasi maksimum 30 hari.
    let deleteAt: Date | undefined;
    const fileRetention = clampFileRetentionSeconds(body.fileRetention);

    if (fileRetention > 0) {
      deleteAt = new Date();
      deleteAt.setSeconds(deleteAt.getSeconds() + fileRetention);
    }

    // [docs/43 §43.16.2 T2] Key acak tanpa userId/ekstensi: kebocoran satu
    // lampiran tidak mengaitkan seluruh file ke akun, dan jenis media hanya
    // diketahui klien. Kepemilikan dibuktikan token HMAC (bukan bentuk key).
    const key = buildObjectKey(targetFolder)

    // [AUDIT media purge] Tanpa baris ini, hapus akun / dead-man switch tidak
    // punya cara menemukan blob ini (key tidak memuat userId). Gagal mencatat =
    // jangan terbitkan URL: objek tanpa pemilik akan abadi di bucket.
    await registerUploadedObject(prisma as unknown as UploadLedgerDb, {
      ownerId: req.user!.id,
      objectKey: key,
      folder: targetFolder,
      deleteAt,
    })

    // [AUDIT account-delete race] Penanda bisa dipasang SETELAH pemeriksaan di
    // awal request. Baca ulang setelah baris ledger ditulis; bila akun sedang
    // dihapus, buang baris itu supaya purge tidak melewatkan objek baru.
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

// === 0.1 BURNER CHAT PRESIGNED URL (ANONYMOUS) ===
router.post('/burner-presigned', uploadLimiter, async (req, res, next) => {
  try {
    if (!storageConfigured()) {
      return res.status(503).json({ error: 'STORAGE_NOT_CONFIGURED' })
    }

    // [PRIVACY 2026-12-01] Nama file tidak diminta di jalur burner juga.
    // [AUDIT 2026-12-08] Same Express 5 guard as the authenticated route: no
    // JSON body must give 400, not a TypeError turned 500.
    const body = (req.body ?? {}) as {
      fileType?: string
      folder?: string
      fileSize?: unknown
      fileRetention?: unknown
    }
    const { fileType, folder } = body

    if (!fileType || folder !== 'attachments') {
      return res.status(400).json({ error: 'Missing required fields or invalid folder for burner' })
    }

    if (fileType !== 'application/octet-stream') {
      return res.status(400).json({ error: "Protocol violation: Only encrypted 'application/octet-stream' payloads are permitted." })
    }

    // [AUDIT 2026-10-24] Sama seperti jalur ber-login: angka dari klien dipakai
    // sebagai `ContentLength` yang ditandatangani, jadi batas 50 MB ditegakkan
    // R2, bukan hanya dipercaya dari body.
    const sizeCheck = validateUploadSize(body.fileSize, resolveUploadPolicy('burner', null));
    if (!sizeCheck.ok) {
      return res.status(400).json({
        error: sizeCheck.error === 'FILE_SIZE_REQUIRED'
          ? 'FILE_SIZE_REQUIRED: fileSize (byte) wajib dikirim agar server bisa mengunci ukuran upload.'
          : 'Payload too large. Maximum size is 50MB.',
        code: sizeCheck.error,
        maxMB: sizeCheck.maxMB
      });
    }

    // [AUDIT F-06] retensi burner juga dibatasi (TTL URL tetap 5 menit).
    // Burner tidak punya akun pemilik, jadi retensi default harus positif:
    // host room burner hidup 7 hari. Tanpa ini lampiran burner tidak pernah
    // dihapus oleh ledger/lifecycle.
    const requestedRetention = clampFileRetentionSeconds(body.fileRetention);
    const fileRetention = requestedRetention > 0
      ? requestedRetention
      : BURNER_ATTACHMENT_RETENTION_SECONDS;
    const deleteAt = new Date();
    deleteAt.setSeconds(deleteAt.getSeconds() + fileRetention);

    // [docs/43 §43.16.2 T2] acak tanpa ekstensi; tidak ada penghapusan oleh
    // klien di jalur burner sehingga tidak butuh token kepemilikan. Baris
    // ledger transien tetap ditulis supaya cleanup bisa menghapus blob setelah
    // retensi, bukan menggantungkan diri pada lifecycle bucket.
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

// [AUDIT 2026-10-24] Route `POST /groups/:id/avatar` DIHAPUS: router ini tidak
// memasang multer sehingga `req.file` selalu undefined, handler hanya
// mengembalikan `fileUrl` yang dikirim klien tanpa menulis apa pun, dan avatar
// grup kini lewat `PUT /api/conversations/:id/details`. Ia hanya memotong
// kuota `uploadLimiter` (20/jam) milik pengguna.

export default router
