import { sendJsonToUser, broadcastToUsers, emitEventToUser, emitEventToUsers } from '../network/redisBridge.js';
import { clearAuthCookies } from '../utils/sessionUtils.js';
import { redisClient } from '../lib/redis.js';
import { TransportOpCode } from '@nyx/shared';
// [docs/28 Tier 1.5 / D14] key cache Redis memakai tag, bukan userId asli.
// [docs/28 Tier 4] identitas at-rest: key Redis tidak menyematkan userId asli.
import { identityKey, identityTag } from '../utils/redisIdentity.js';
// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
import { Router } from 'express'
import jwt from 'jsonwebtoken'
import { hashPassword, verifyPassword } from '../utils/password.js'
import { env } from '../config.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth } from '../middleware/auth.js'
// [docs/35 Fase 4] Pencarian dibatasi per akun + per IP (endpoint enumerasi).
import { searchIpLimiter, searchLimiter } from '../middleware/rateLimiter.js'
import { z } from 'zod'
import { zodValidate } from '../utils/validate.js'
import { ApiError } from '../utils/errors.js'
import { sanitizeForLog } from '../utils/logger.js'
import { asUserId, SEARCH_OPRF_SUITE, type UserId } from '@nyx/shared'
import { AuthJwtPayload } from '../types/auth.js';
import {
  deviceInstallationTag,
  identifierLookupCandidates,
  isSearchableIdentifier,
  isShareId,
  openAtRest,
  pepperedIdentifier,
} from '../utils/atRestSecrets.js';
import { ensureUserShareId } from '../utils/userShareId.js';
import {
  purgeSealedUserRows, resolveRoutingUser, routingCandidates, tagCandidates,
  type SealedOwnedRowsPrisma
} from '../utils/routingIdentity.js';
// [docs/31 §31.6b] Kunci objek backup akun (HMAC tanpa userId) — dihapus saat
// akun dihapus, lihat langkah 1b di DELETE /me.
// [docs/35 Fase 4d] Snapshot PIR dibangun dari baris User + Device: setiap
// penulisan yang terlihat di pencarian menandai generasi supaya job interval
// (3 menit) membangun ulang, bukan menunggu cron harian.
import { markPirSnapshotDirty } from '../pir/dirty.js';
// [docs/30 §30.5 WS-A] Rotasi kunci identitas → entri log KT (verifikasi kepemilikan identifier).
import { identityKeysChanged, publishIdentityKeyChange } from '../utils/ktIdentityLog.js';
import { evaluateSearchOprf, isSearchOprfEnabled } from '../utils/searchOprf.js';
// [AUDIT media purge] Ledger objek R2: hapus lampiran berdasarkan kepemilikan
// server, bukan daftar key dari klien.
import { purgeUserCloudObjects, type UploadLedgerDb } from '../utils/uploadsLedger.js';
// [AUDIT me/keys] Payload encryptedPrivateKeys wajib divalidasi + benar-benar
// ditulis (dulu skema membuang field-nya sehingga update diam-diam hilang).
import { toEncryptedPrivateKeyPatch, validateEncryptedPrivateKeysPayload } from '../utils/encryptedKeysSync.js';

const router: Router = Router()
router.use(requireAuth)

// --- STATIC ROUTES (Must be before /:id) ---

// GET authenticated user details (Me)
router.get('/me', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const userId = req.user.id
    
    let user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, usernameHash: true, shareId: true, role: true, encryptedProfile: true, isVerified: true, hasCompletedOnboarding: true, autoDestructDays: true, subscriptionTier: true, subscriptionExpiresAt: true }
    })

    if (!user) throw new ApiError(404, 'User not found');
    // [docs/28 §R5] Baris legacy: isi shareId sekali saat /me.
    const shareId = await ensureUserShareId(user);

    // RESTORE: Lazy Expiration Check
    let systemAlert: { type: 'subscription_expiring', daysLeft: number } | undefined = undefined;

    if (user.subscriptionTier === 'SUBSCRIBER' && user.subscriptionExpiresAt) {
        const now = new Date();
        const expiry = new Date(user.subscriptionExpiresAt);
        const timeDiff = expiry.getTime() - now.getTime();
        const daysLeft = Math.ceil(timeDiff / (1000 * 3600 * 24));

        if (daysLeft <= 0) {
            console.log(`[Auth] Subscription expired for user ${identityTag(userId)}. Downgrading to FREE.`);
            user = await prisma.user.update({
                where: { id: userId },
                data: { subscriptionTier: 'FREE', subscriptionExpiresAt: null },
                select: { id: true, usernameHash: true, shareId: true, role: true, encryptedProfile: true, isVerified: true, hasCompletedOnboarding: true, autoDestructDays: true, subscriptionTier: true, subscriptionExpiresAt: true }
            });
        } else if (daysLeft <= 7) {
            systemAlert = { type: 'subscription_expiring', daysLeft };
        }
    }

    res.json({ ...user, shareId, systemAlert })
  } catch (error) { next(error) }
})

// GET devices (Me)
router.get('/me/devices', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const userId = req.user.id
    const authUser = req.user as AuthJwtPayload;

    const devices = await prisma.device.findMany({
      where: { userId },
      // [docs/28 Tier 2 — B4] lastActiveAt kini di-bucket (15 menit) → tie-break
      // deterministik dengan createdAt supaya pemilihan device stabil.
      orderBy: [{ lastActiveAt: 'desc' }, { createdAt: 'desc' }],
      // [docs/28 Tier 1.5] label perangkat tersimpan ter-seal → dibuka saat read.
      select: { id: true, nameSealed: true, lastActiveAt: true, createdAt: true }
    })

    res.json(await Promise.all(devices.map(async (d) => ({
      id: d.id,
      name: (await openAtRest(d.nameSealed)) ?? 'Unknown Device',
      lastActiveAt: d.lastActiveAt,
      createdAt: d.createdAt,
      isCurrent: d.id === authUser.deviceId
    }))))
  } catch (error) { next(error) }
})

// GET blocked users (Me)
router.get('/me/blocked', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const userId = req.user.id

    // [docs/28 Tier 1.3 — D9] baris block menyimpan tag TER-SEAL. Server membuka
    // tag di sini supaya kontrak klien (`{id}[]`) tidak berubah, sementara dump DB
    // tidak memuat pasangan identitas.
    const rows = await prisma.blockedUser.findMany({
      // [docs/37 P6] kandidat kunci aktif + legacy (baris pra-rotasi).
      where: { blockerTag: { in: await tagCandidates(userId) } },
      select: { blockedTag: true }
    })

    const blockedIds = (await Promise.all(rows.map(r => resolveRoutingUser(r.blockedTag))))
      .filter((id): id is string => !!id)

    if (blockedIds.length === 0) return res.json([])

    const blockedUsers = await prisma.user.findMany({
      where: { id: { in: blockedIds } },
      select: { id: true, encryptedProfile: true, isVerified: true }
    })

    res.json(blockedUsers)
  } catch (error) { next(error) }
})

// ============================================================================
// [CONTACT STORE P1 2026-10-05] Backup daftar kenalan — SATU blob opaque per
// user. Isi = ContactBundle (shared) terenkripsi klien (XChaCha, kunci dari
// identity key). Server menyimpan ciphertext + version (hash isi untuk fetch
// kondisional); TIDAK bisa membaca isi — zero-knowledge tetap utuh.
// ============================================================================

// GET bundle milik sendiri (null bila belum ada). Fetch kondisional:
// ?version=<n> sama dengan tersimpan → { encryptedBundle: null, unchanged: true }
// (hemat transfer blob saat device lain sudah sinkron).
router.get('/me/contact-bundle', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { encryptedContactBundle: true, contactBundleVersion: true }
    });
    if (!user?.encryptedContactBundle) return res.json({ encryptedBundle: null });
    const requested = req.query.version !== undefined ? Number(req.query.version) : null;
    if (requested !== null && Number.isFinite(requested) && user.contactBundleVersion === requested) {
      return res.json({ encryptedBundle: null, unchanged: true });
    }
    res.json({ encryptedBundle: user.encryptedContactBundle, version: user.contactBundleVersion })
  } catch (error) { next(error) }
})

// PUT bundle (upsert). Rate limit atomik (Lua INCR+EXPIRE — pola redisBridge;
// jangan incr-then-expire). Debounce klien 10 detik + version-hash guard
// membuat push realistis jauh di bawah batas ini; batas menahan flood blob.
const CONTACT_BUNDLE_MAX_CHARS = 512 * 1024; // ~ribuan kontak (JSON ~200B/kontak)
const CONTACT_BUNDLE_PUT_PER_HOUR = 30;
router.put('/me/contact-bundle', zodValidate({
  body: z.object({
    encryptedBundle: z.string().min(1).max(CONTACT_BUNDLE_MAX_CHARS),
    // Version = hash 31-bit dari klien — cap eksplisit ke rentang Postgres Int
    // (2^31-1) agar klien lama/ liar ditolak bersih di sini (400), bukan
    // meledak sebagai error Prisma di kolom `Int?` (Postgres INTEGER).
    version: z.number().int().min(0).max(0x7fffffff)
  })
}), async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const { encryptedBundle, version } = req.body as { encryptedBundle: string; version: number };
    // [docs/28 Tier 4] tag (bukan userId) supaya snapshot Redis tidak memetakan pemilik bundle.
    const windowKey = `rl:contact-bundle:${identityTag(req.user.id)}:${Math.floor(Date.now() / 3_600_000)}`;
    const count = Number(await redisClient.eval(`
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return current
`, { keys: [windowKey], arguments: ['3600'] }));
    if (count > CONTACT_BUNDLE_PUT_PER_HOUR) {
      return res.status(429).json({ error: 'CONTACT_BUNDLE_RATE_LIMIT' });
    }
    await prisma.user.update({
      where: { id: req.user.id },
      data: { encryptedContactBundle: encryptedBundle, contactBundleVersion: version }
    });
    res.json({ success: true })
  } catch (error) { next(error) }
})

// DELETE bundle (jalur nuke/wipe — bukan penghapusan biasa)
router.delete('/me/contact-bundle', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    await prisma.user.update({
      where: { id: req.user.id },
      data: { encryptedContactBundle: null, contactBundleVersion: null }
    });
    res.json({ success: true })
  } catch (error) { next(error) }
})

// --- MUTATION ROUTES (Me) ---

// UPDATE user profile (Me)
router.put('/me', 
  zodValidate({
    body: z.object({
      encryptedProfile: z.string().optional(),
      autoDestructDays: z.number().min(0).max(365).optional()
    })
  }),
  async (req, res, next) => {
    try {
      if (!req.user) throw new ApiError(401, 'Authentication required.')
      const userId = req.user.id
      const { encryptedProfile, autoDestructDays } = req.body

      const existingUser = await prisma.user.findUnique({ where: { id: userId } })
      const dataToUpdate: { encryptedProfile?: string, autoDestructDays?: number } = {}
      if (encryptedProfile !== undefined) dataToUpdate.encryptedProfile = encryptedProfile
      if (autoDestructDays !== undefined) dataToUpdate.autoDestructDays = autoDestructDays

      const updatedUser = await prisma.user.update({
        where: { id: userId },
        data: dataToUpdate,
        select: { id: true, encryptedProfile: true, isVerified: true, hasCompletedOnboarding: true, autoDestructDays: true }
      })

      if (encryptedProfile !== undefined && (!existingUser || encryptedProfile !== existingUser.encryptedProfile)) {
        // Nama/avatar tersimpan di record PIR — tanpa penanda, hasil pencarian
        // menampilkan profil lama hingga sehari.
        void markPirSnapshotDirty('profile-update')
        await emitEventToUser(userId, 'user:updated', { id: updatedUser.id as UserId, encryptedProfile: updatedUser.encryptedProfile })

        // BUGFIX: profile update hanya dikirim ke diri sendiri, sehingga kontak lain
        // di chatlist/header tidak pernah melihat nama/avatar baru sampai mereka
        // menerima pesan baru (yang menyertakan encryptedProfile terbaru).
        // Broadcast ke semua pengguna yang berbagi percakapan dengan user ini.
        // [T3b TOKEN-FIRST] userId bersifat routing-only & nullable — baris tanpa
        // userId (membership murni token) dilewati (tidak ada jalur push ke sana).
        try {
          // [docs/28 Tier 1.2] kolom userId = routing identity ter-seal:
          // lookup pakai nilai kanonik, hasil dibaca balik via resolveRoutingUser
          // sebelum dipakai sebagai target push.
          const myCandidates = await routingCandidates(userId)
          const memberships = await prisma.userHiddenConversation.findMany({
            where: { userId: { in: myCandidates } },
            select: { conversationId: true }
          })
          const convIds = memberships.map(m => m.conversationId)
          if (convIds.length > 0) {
            const peers = await prisma.userHiddenConversation.findMany({
              where: { conversationId: { in: convIds }, userId: { not: null, notIn: myCandidates } },
              select: { userId: true },
              distinct: ['userId']
            })
            const peerPayload = { id: updatedUser.id as UserId, encryptedProfile: updatedUser.encryptedProfile }
            for (const p of peers) {
              const peerId = await resolveRoutingUser(p.userId)
              if (peerId) await emitEventToUser(peerId, 'user:updated', peerPayload)
            }
          }
        } catch (broadcastErr) {
          console.warn('[Profile] Failed to broadcast profile update to peers:', broadcastErr)
        }
      }

      res.json(updatedUser)
    } catch (error) { next(error) }
  }
)

// BLOCK User
router.post('/:id/block', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.');
    const blockerId = req.user.id;
    const blockedId = req.params.id;
    
    if (blockerId === blockedId) throw new ApiError(400, 'You cannot block yourself.');
    
    const targetUser = await prisma.user.findUnique({ where: { id: blockedId } });
    if (!targetUser) throw new ApiError(404, 'User not found.');

    // [docs/28 D9] pasangan disimpan sebagai tag ter-seal (deterministik).
    // [docs/37 P6] pasangan lama bisa memakai kunci seal berbeda setelah rotasi,
    // jadi cek kandidat dulu — `upsert` by compound unique akan membuat baris
    // duplikat untuk pasangan yang sudah diblokir sebelum re-seal.
    const [blockerCandidates, blockedCandidates] = [
      await tagCandidates(blockerId),
      await tagCandidates(blockedId),
    ];
    const existingBlock = await prisma.blockedUser.findFirst({
      where: {
        blockerTag: { in: blockerCandidates },
        blockedTag: { in: blockedCandidates },
      },
      select: { id: true },
    });
    if (!existingBlock) {
      await prisma.blockedUser.create({
        data: { blockerTag: blockerCandidates[0]!, blockedTag: blockedCandidates[0]! },
      });
    }

    res.json({ message: 'User blocked successfully', blockedId });
  } catch (error) {
    next(error);
  }
});

// UNBLOCK User
router.delete('/:id/block', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.');
    const blockerId = req.user.id;
    const blockedId = req.params.id;

    // [docs/28 D9] unblock = hapus baris berdasarkan pasangan tag.
    // [docs/37 P6] kedua kandidat kunci, supaya baris lama ikut terhapus.
    await prisma.blockedUser.deleteMany({
      where: {
        blockerTag: { in: await tagCandidates(blockerId) },
        blockedTag: { in: await tagCandidates(blockedId) },
      },
    });

    res.json({ message: 'User unblocked successfully', blockedId });
  } catch (error) {
    next(error);
  }
});

// REMOVE device (Session Revocation)
router.delete('/me/devices/:deviceId', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.');
    const authUser = req.user as AuthJwtPayload;
    const targetDeviceId = req.params.deviceId;

    // 1. Validasi kepemilikan dan Hapus perangkat
    const deletedInfo = await prisma.device.deleteMany({
        where: { id: targetDeviceId, userId: authUser.id }
    });

    if (deletedInfo.count === 0) {
        throw new ApiError(404, "Device not found or already removed.");
    }

    // 2. Hapus Refresh Token (Memutus sesi JWT perangkat tersebut secara paksa)
    await prisma.refreshToken.deleteMany({
        where: { deviceId: targetDeviceId }
    });

    // 3. Kick WebTransport Connection
    try {
      await sendJsonToUser(authUser.id, TransportOpCode.KICK, { deviceId: targetDeviceId }, false, targetDeviceId);
    } catch (err) {
      console.error("[Users] Failed to send KICK to device:", err);
    }

    res.json({ message: "Device access revoked successfully." });
  } catch (e) { 
      next(e); 
  }
});

// UPDATE Public Keys (Me)
const isValidBase64Url = (str: string, expectedBytes?: number) => {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(str)) return false;
  if (expectedBytes) {
    try {
      const buf = Buffer.from(str, 'base64url');
      if (buf.byteLength !== expectedBytes) return false;
    } catch {
      return false;
    }
  }
  return true;
};

const validateKey = (expectedBytes?: number) => z.string().refine(val => isValidBase64Url(val, expectedBytes), { message: `Invalid key format or length (expected ${expectedBytes || 'valid base64url'})` });

const base64UrlRegex = /^[A-Za-z0-9_-]+$/
router.put('/me/keys',
  zodValidate({
    body: z.object({
      pqPublicKey: validateKey(1216),
      signingKeyV2: validateKey(1952),
      // [AUDIT me/keys] Salinan bundle kunci privat terenkripsi password.
      // Sebelumnya handler membacanya tetapi skema tidak mendaftarkannya, jadi
      // zod membuang field dan kolom device tidak pernah berubah.
      encryptedPrivateKeys: z.string().min(1).max(100_000).optional(),
      // [docs/30 §30.5 WS-A] Identifier mentah Argon2id (base64url 32 byte) untuk
      // entri log saat kunci identitas berubah; opsional (klien lama tetap jalan).
      usernameHash: z.string().regex(base64UrlRegex, { message: 'Invalid identifier format.' }).optional()
    })
  }),
  async (req, res, next) => {
    try {
      if (!req.user) throw new ApiError(401, 'Authentication required.')

      const authUser = req.user as AuthJwtPayload;
      const userId = authUser.id;
      const deviceId = authUser.deviceId;
      if (!deviceId) throw new ApiError(400, 'Device ID missing from session.')

      const { pqPublicKey, signingKeyV2, encryptedPrivateKeys, usernameHash } = req.body
      const encryptedKeysPayload = validateEncryptedPrivateKeysPayload(encryptedPrivateKeys)

      // [docs/30 §30.5 WS-A] Material identitas SEBELUM update — dasar keputusan
      // "kunci benar-benar berubah" (upload ulang yang sama bukan rotasi).
      const previousIdentity = await prisma.device.findUnique({
        where: { id: deviceId },
        select: { pqPublicKey: true, signingKeyV2: true },
      })
      // [docs/28 Tier 0 — D7] index fingerprint mentah sebelum disimpan.
      const _fp = req.headers['x-nyx-fingerprint'];
      const fingerprint = typeof _fp === 'string' ? pepperedIdentifier(_fp) : undefined;
      const _iid = req.headers['x-nyx-installation-id'];
      const installationId = typeof _iid === 'string' ? _iid : undefined;

      // FIX 2: Konversi String Base64 dari Client menjadi Buffer untuk Prisma Bytes
      await prisma.device.update({
        where: { id: deviceId },
        data: {
            pqPublicKey: Buffer.from(pqPublicKey, 'base64url'),
            signingKeyV2: Buffer.from(signingKeyV2, 'base64url'),
            ...(encryptedKeysPayload ? toEncryptedPrivateKeyPatch(encryptedKeysPayload) : {}),
            fingerprint: fingerprint || undefined,
            // [docs/28 Tier 1.5] anchor disimpan sebagai TAG (bukan nilai mentah).
            installationTag: installationId ? deviceInstallationTag(installationId) : undefined
        }
      })

      // Invalidate cached identity/prekey bundles agar recipient tidak menerima key lama (stale up to 1h)
      // [docs/28 Tier 1.5 / D14] sufiks key = tag (Redis tak memuat userId asli).
      await Promise.all([
        redisClient.del(identityKey('cache:keys:bundle', userId)),
        redisClient.del(identityKey('cache:keys:public', userId))
      ]).catch((e: unknown) => console.warn('[Keys] Failed to invalidate key cache:', e))

      // Kunci publik device ikut tersalin ke record PIR (bundle untuk lawan
      // bicara), jadi rotasi harus terlihat di snapshot berikutnya.
      void markPirSnapshotDirty('keys-update')

      // [docs/30 §30.5 WS-A] Rotasi kunci identitas WAJIB terlihat di log —
      // fire-and-forget, tidak pernah menggagalkan respons.
      if (
        identityKeysChanged(previousIdentity, {
          pqIdentityKey: Buffer.from(pqPublicKey, 'base64url'),
          signingKeyV2: Buffer.from(signingKeyV2, 'base64url'),
        })
      ) {
        void publishIdentityKeyChange({
          userId,
          usernameHash,
          pqIdentityKey: Buffer.from(pqPublicKey, 'base64url'),
          signingKeyV2: Buffer.from(signingKeyV2, 'base64url'),
        })
      }

      res.status(200).json({ message: 'Keys updated successfully.' })
    } catch (error) { next(error) }
  }
)

// COMPLETE Onboarding (Me)
router.post('/me/complete-onboarding', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    await prisma.user.update({ where: { id: req.user.id }, data: { hasCompletedOnboarding: true } })
    void markPirSnapshotDirty('onboarding-complete')
    res.status(200).json({ success: true })
  } catch (error) { next(error) }
})

// DELETE account (Me)
router.delete('/me', zodValidate({
  body: z.object({
    password: z.string()
  })
}), async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const userId = req.user.id
    const { password } = req.body

    const user = await prisma.user.findUnique({ where: { id: userId } })
    if (!user) throw new ApiError(404, 'User not found')

    const ok = await verifyPassword(password, user.passwordHash)
    if (!ok) throw new ApiError(401, 'Invalid password')

    // 1. [AUDIT media purge] Hapus SEMUA objek awan milik akun: lampiran lewat
    // ledger + backup `.nyxbak` (key HMAC tanpa userId). Dulu klien mengirim
    // `fileKey` (kunci dekripsi) dan server menyaring nama berprefix
    // `${userId}-` — filter yang tidak pernah cocok lagi sejak key objek
    // menjadi `<folder>/<uuid>`, dan daftar dari klien tidak lengkap untuk 1:1
    // (senderId null).
    //
    // Sengaja TIDAK ditelan: bila R2 gagal, akun belum dihapus dan user bisa
    // mengulang. Menghapus akun lebih dulu akan menghilangkan satu-satunya
    // pemetaan kepemilikan objek dan meninggalkan blob yatim selamanya.
    try {
      await purgeUserCloudObjects(prisma as unknown as UploadLedgerDb, userId)
    } catch (error) {
      // Kode eksplisit supaya klien bisa membedakan "storage sedang tidak
      // tersedia, coba lagi" dari "password salah" — sebelumnya keduanya 500
      // generik, di momen paling buruk untuk produk privasi.
      console.error('[Users] gagal menghapus objek awan saat hapus akun:', sanitizeForLog(String(error)))
      throw new ApiError(503, 'ACCOUNT_DELETE_STORAGE_UNAVAILABLE')
    }

    // 2. Bersihkan tabel milik user yang TIDAK lagi punya FK cascade
    // [docs/28 D8/D9]: Story (authorTag) & BlockedUser (blockerTag/blockedTag).
    await purgeSealedUserRows(prisma as unknown as SealedOwnedRowsPrisma, userId)

    // 3. Delete user
    await prisma.user.delete({ where: { id: userId } })
    // Akun yang dihapus harus hilang dari snapshot pada rebuild berikutnya.
    void markPirSnapshotDirty('account-delete')

    // 4. Clear cookies (opsi konsisten dengan setAuthCookies)
    clearAuthCookies(res)

    // 5. KICK WebTransport connections
    try {
      await emitEventToUser(userId, 'auth:banned', { reason: 'Account deleted' });
      await sendJsonToUser(userId, TransportOpCode.KICK, { reason: 'Account deleted' });
    } catch (err) {
      console.error("[Users] Failed to send KICK on deletion:", err);
    }

    res.status(204).send()
  } catch (error) { next(error) }
})

// LOGOUT (Me)
router.post('/me/logout', async (req, res, next) => {
  try {
    const refreshToken = req.cookies?.rt
    if (refreshToken) {
      try {
        const payload = jwt.verify(refreshToken, env.jwtSecret) as { jti: string };
        if (payload.jti) {
          await prisma.refreshToken.deleteMany({ where: { jti: payload.jti } });
        }
      } catch (e) {
        // Token invalid or expired, just proceed
      }
    }

    clearAuthCookies(res)
    res.status(200).json({ success: true })
  } catch (error) { next(error) }
})

// --- PARAMETERIZED ROUTES (Must be last) ---

// [docs/35 Fase 4a] Evaluasi OPRF untuk blind index pencarian. Klien mengirim
// elemen ter-blind; server tidak pernah melihat identifier atau index akhir.
// Default mati sampai cutover penuh (PIR_OPRF_ENABLED=1).
router.post('/search/oprf', searchIpLimiter, searchLimiter, async (req, res, next) => {
  try {
    if (!isSearchOprfEnabled()) throw new ApiError(503, 'PIR_OPRF_DISABLED')
    const { blinded } = req.body ?? {}
    if (typeof blinded !== 'string' || blinded.length !== 43 || !/^[A-Za-z0-9_-]+$/.test(blinded)) {
      throw new ApiError(400, 'INVALID_OPRF_BLINDED')
    }
    const blindedBytes = Buffer.from(blinded, 'base64url')
    if (blindedBytes.length !== 32 || blindedBytes.toString('base64url') !== blinded) {
      throw new ApiError(400, 'INVALID_OPRF_BLINDED')
    }
    let evaluated: Uint8Array
    try {
      evaluated = evaluateSearchOprf(new Uint8Array(blindedBytes))
    } catch {
      throw new ApiError(400, 'INVALID_OPRF_BLINDED')
    }
    res.setHeader('Cache-Control', 'no-store')
    res.json({
      suite: SEARCH_OPRF_SUITE,
      evaluated: Buffer.from(evaluated).toString('base64url'),
    })
  } catch (error) { next(error) }
})

// SEARCH users (Blind Indexing)
router.get('/search', searchIpLimiter, searchLimiter, async (req, res, next) => {
  try {
    const { q } = req.query
    if (!q || typeof q !== 'string') throw new ApiError(400, 'Search query is required.')

    if (!req.user) throw new ApiError(401, 'Authentication required.')

    // [docs/35 Fase 4 — R5] Hanya hash yang boleh dicari: 43-char base64url
    // (Argon2id klien) atau 64-hex (blind index ter-pepper dari link berbagi).
    // Nilai mentah ditolak SEBELUM menyentuh DB: sebelumnya server mau
    // menghitungkan HMAC untuk tebakan apa pun, sehingga dump DB + akses API
    // hidup menjadi oracle keanggotaan. Penolakan ini berlaku untuk semua akun
    // (termasuk yang terverifikasi) — klien memang selalu meng-hash lebih dulu.
    if (!isSearchableIdentifier(q)) {
      throw new ApiError(400, 'INVALID_IDENTIFIER_HASH: Search hanya menerima hash identifier (43 karakter base64url atau 64 hex).');
    }

    // [docs/28 §R5] shareId (`s1_…`) adalah ID publik acak → lookup kolom
    // sendiri, bukan blind index. Bentuk hash tetap lewat `usernameHash`
    // (43-char Argon2id klien / 64-hex echo legacy).
    const shareLookup = isShareId(q)
    const users = await prisma.user.findMany({
      where: shareLookup
        ? { shareId: q.trim() }
        : {
            // [docs/35 Fase 4a] Prioritaskan index OPRF untuk hash 64-hex,
            // tanpa memutus baris legacy yang masih memakai usernameHash.
            OR: [
              { usernameHash: { in: identifierLookupCandidates(q) } },
              { oprfIndex: q },
            ],
          },
      take: shareLookup ? 1 : 20,
      select: { 
        id: true, 
        encryptedProfile: true, 
        isVerified: true, 
        hasCompletedOnboarding: true, 
        devices: { 
          // [docs/28 Tier 2 — B4] lastActiveAt kini di-bucket (15 menit) → tie-break
      // deterministik dengan createdAt supaya pemilihan device stabil.
      orderBy: [{ lastActiveAt: 'desc' }, { createdAt: 'desc' }], 
          take: 1, 
          select: { pqPublicKey: true, signingKeyV2: true } 
        } 
      }
    })
    
    const mappedUsers = users.map(user => {
      const latestDevice = user.devices[0];
      return {
        id: user.id,
        encryptedProfile: user.encryptedProfile,
        isVerified: user.isVerified,
        hasCompletedOnboarding: user.hasCompletedOnboarding,
        pqPublicKey: latestDevice?.pqPublicKey ? Buffer.from(latestDevice.pqPublicKey).toString('base64url') : null,
        signingKeyV2: latestDevice?.signingKeyV2 ? Buffer.from(latestDevice.signingKeyV2).toString('base64url') : null
      }
    });
    
    res.json(mappedUsers)
  } catch (error) { next(error) }
})

// GET user by ID
router.get('/:id', async (req, res, next) => {
  try {
    // [AUDIT PASS 2 — N-01] `router.use(requireAuth)` di atas sudah menutup
    // seluruh router; guard eksplisit ini menjaga rute ini tidak pernah jatuh ke
    // akses anonim bila kelak dipasang ulang / dipindah.
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const user = await prisma.user.findUnique({
      where: { id: req.params.id },
      select: { 
        id: true, 
        encryptedProfile: true, 
        isVerified: true, 
        hasCompletedOnboarding: true,
        // Kunci publik device (blind) — dibutuhkan client untuk safety number /
        // verify encryption handshake di modal profil. Tanpa ini modal selalu
        // menampilkan "user belum menyiapkan kunci".
        devices: {
          // [docs/28 Tier 2 — B4] lastActiveAt kini di-bucket (15 menit) → tie-break
      // deterministik dengan createdAt supaya pemilihan device stabil.
      orderBy: [{ lastActiveAt: 'desc' }, { createdAt: 'desc' }],
          take: 1,
          select: { pqPublicKey: true, signingKeyV2: true }
        }
      }
    })
    if (!user) return res.status(404).json({ error: 'User not found' })

    const latestDevice = user.devices[0]
    res.json({
      id: user.id,
      encryptedProfile: user.encryptedProfile,
      isVerified: user.isVerified,
      hasCompletedOnboarding: user.hasCompletedOnboarding,
      pqPublicKey: latestDevice?.pqPublicKey ? Buffer.from(latestDevice.pqPublicKey).toString('base64url') : null,
      signingKeyV2: latestDevice?.signingKeyV2 ? Buffer.from(latestDevice.signingKeyV2).toString('base64url') : null
    })
  } catch (error) { next(error) }
})

export default router
