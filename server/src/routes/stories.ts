import express from 'express';
import { prisma } from '../lib/prisma.js';
import { requireAuth } from '../middleware/auth.js';
import { redisClient } from '../lib/redis.js';
import { storyAuthorTag, tagCandidates, resolveRoutingUser } from '../utils/routingIdentity.js';
// [docs/28 Tier 4] key Redis rate-limit tidak menyematkan userId asli.
import { identityTag } from '../utils/redisIdentity.js';
// [docs/43 §43.16.3] waktu story dibulatkan; `expiresAt` diturunkan dari nilai
// kasar yang SAMA supaya selisihnya tidak membocorkan createdAt presisi.
import { messageTimeBucket } from '../utils/temporalBucket.js';
// [AUDIT story] Batas payload + kuota 24 jam; media story ikut dihapus dari R2.
import { z } from 'zod';
import { zodValidate } from '../utils/validate.js';
import { isValidObjectKey } from '../utils/uploadLimits.js';
import { deleteObjectsAndForget, type UploadLedgerDb } from '../utils/uploadsLedger.js';

const router = express.Router();

/** Payload story terenkripsi maksimum (string base64url). */
export const STORY_MAX_PAYLOAD_BYTES = 256 * 1024;
/** Kuota pembuatan story per akun per 24 jam. */
export const STORY_CREATE_DAILY_LIMIT = 20;

// ============================================================================
// [P3 2026-10-05] Enforcement story:
//  • Blocklist: story pengirim yang MEMBLOKIR requester tidak dapat dibaca
//    (403). Data relasi sudah server-side (BlockedUser) dan kedua pihak
//    authenticated — zero-knowledge isi pesan tidak tersentuh; requester hanya
//    tahu "tidak diizinkan". Dulu endpoint GET /user/:userId menerima siapa pun
//    (metadata polling: jam post, ukuran payload) — audit temuan #8.
//  • Rate limit per (requester, target): atomik Lua INCR+EXPIRE (pola
//    redisBridge — JANGAN incr-then-expire, ada race proses mati).
// ============================================================================
const STORY_VIEW_PER_HOUR = 120;
const RATE_LIMIT_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return current
`;

async function isStoryViewAllowed(requesterId: string, targetId: string): Promise<'ok' | 'blocked' | 'rate_limited'> {
  // Pengirim yang memblokir requester → tolak.
  // [docs/28 Tier 1.3 — D9] relasi block kini disimpan sebagai pasangan tag
  // ter-seal (deterministik), jadi pengecekannya tetap satu lookup.
  const block = await prisma.blockedUser.findFirst({
    // [docs/37 §37.4 P6] `in` kandidat supaya baris lama (kunci id 0) dan baru
    // (ENC2) sama-sama terbaca selama rotasi kunci at-rest.
    where: {
      blockerTag: { in: await tagCandidates(targetId) },
      blockedTag: { in: await tagCandidates(requesterId) },
    },
    select: { id: true }
  });
  if (block) return 'blocked';
  const hourBucket = Math.floor(Date.now() / 3_600_000);
  // [docs/28 Tier 4] dua sisi di-tag: dump Redis tidak lagi memetakan "siapa melihat story siapa".
  const key = `rl:story-view:${identityTag(requesterId)}:${identityTag(targetId)}:${hourBucket}`;
  try {
    const count = Number(await redisClient.eval(RATE_LIMIT_LUA, { keys: [key], arguments: ['3600'] }));
    if (count > STORY_VIEW_PER_HOUR) return 'rate_limited';
  } catch (_e) {
    // Redis down → fail-open (ketersediaan > pembatasan metadata)
  }
  return 'ok';
}

/**
 * Whitelist field yang boleh keluar ke klien.
 *
 * [docs/28 D8 — JANGAN dihapus] `authorTag` TIDAK boleh dikirim: nilai ter-seal
 * yang sama juga dipakai di kolom lain (`UHC.userId`, `blockerTag/blockedTag`).
 * Kalau ia bocor ke klien, penyerang yang punya dump bisa memetakan tag → user
 * (dump + observasi API) dan seluruh proteksi ter-seal itu runtuh. Klien cukup
 * menerima `senderId` asli yang di-resolve server saat request.
 */
function toClientStory(
  story: { id: string; encryptedPayload: string; createdAt: Date; expiresAt: Date },
  senderId: string
) {
  return {
    id: story.id,
    encryptedPayload: story.encryptedPayload,
    createdAt: story.createdAt,
    expiresAt: story.expiresAt,
    senderId,
  };
}

// Create a new story
router.post('/', requireAuth, zodValidate({
  body: z.object({
    // Body global 1 MB saja tidak cukup: satu akun bisa membanjiri DB/R2 dengan
    // ratusan story 1 MB yang bertahan 24 jam. Batas ini adalah batas konten
    // (media sudah terenkripsi, jadi tidak ada lagi pembesaran di server).
    encryptedPayload: z.string().min(1).max(STORY_MAX_PAYLOAD_BYTES),
    // Key objek media (dikirim klien dari presign). Server memverifikasi
    // kepemilikan lewat ledger, lalu menyimpannya supaya hapus/expiry bisa
    // menghapus blob — bukan hanya baris DB.
    mediaObjectKey: z.string().max(255).optional(),
  })
}), async (req, res) => {
  try {
    const { encryptedPayload, mediaObjectKey } = req.body;
    const userId = req.user!.id;

    if (mediaObjectKey !== undefined) {
      if (!isValidObjectKey(mediaObjectKey)) {
        return res.status(400).json({ error: 'Invalid mediaObjectKey' });
      }
      const owned = await prisma.uploadedObject.findFirst({
        where: { objectKey: mediaObjectKey, ownerTag: { in: await tagCandidates(userId) } },
        select: { id: true },
      });
      if (!owned) {
        return res.status(403).json({ error: 'Media object not owned by user' });
      }
    }

    // Kuota 24 jam per akun (atomik Lua, pola yang sama dengan rate limit lain).
    // Key tanpa tanggal: jendela bergulir dari story pertama, bukan reset tengah
    // malam UTC yang bisa memberi 40 story dalam 24 jam.
    //
    // Dihitung SETELAH validasi di atas: dulu INCR berjalan lebih dulu, sehingga
    // request yang ditolak (key rusak / bukan milik user) tetap memakan satu dari
    // 20 jatah — klien yang mengulang setelah memperbaiki unggahan terkunci
    // sehari penuh.
    const quotaKey = `rl:story-create:${identityTag(userId)}`;
    try {
      const count = Number(await redisClient.eval(RATE_LIMIT_LUA, { keys: [quotaKey], arguments: ['86400'] }));
      if (count > STORY_CREATE_DAILY_LIMIT) {
        return res.status(429).json({ error: 'STORY_RATE_LIMIT' });
      }
    } catch (_e) {
      // Redis down → fail-open (ketersediaan > pembatasan).
    }

    const createdAt = messageTimeBucket();
    const expiresAt = new Date(createdAt.getTime() + 24 * 60 * 60 * 1000); // 24 jam dari waktu kasar

    const story = await prisma.story.create({
      data: {
        // [docs/28 D8] penulis disimpan ter-seal, bukan FK userId.
        authorTag: await storyAuthorTag(userId),
        encryptedPayload,
        mediaObjectKey: mediaObjectKey ?? null,
        createdAt,
        expiresAt,
      },
    });

    // Kontrak klien TIDAK berubah: `senderId` tetap dikirim (di-resolve server).
    res.status(201).json(toClientStory(story, userId));
  } catch (error) {
    console.error('[Stories] Create error:', error);
    res.status(500).json({ error: 'Failed to create story' });
  }
});

// Get all active stories for a specific user
router.get('/user/:userId', requireAuth, async (req, res) => {
  try {
    if (!req.user) return res.status(401).json({ error: 'Authentication required.' });
    const requesterId = req.user.id;
    const userId = String(req.params.userId);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(userId)) {
      return res.status(400).json({ error: 'Invalid userId' });
    }
    // [P3] Blocklist + rate limit (lihat header enforcement di atas).
    if (userId !== requesterId) {
      const verdict = await isStoryViewAllowed(requesterId, userId);
      if (verdict === 'blocked') return res.status(403).json({ error: 'STORY_BLOCKED' });
      if (verdict === 'rate_limited') return res.status(429).json({ error: 'STORY_VIEW_RATE_LIMIT' });
    }
    const stories = await prisma.story.findMany({
      where: {
        // [docs/28 D8] lookup by tag ter-seal (deterministik) — bukan kolom identitas.
        // [docs/37 P6] `in` = kandidat kunci aktif + legacy selama re-seal.
        authorTag: { in: await tagCandidates(userId) },
        expiresAt: { gt: new Date() }, // Only active stories
      },
      orderBy: { createdAt: 'asc' },
    });

    // `senderId` = userId yang diminta (server tahu dari request) → kontrak lama.
    res.json(stories.map(s => toClientStory(s, userId)));
  } catch (error) {
    console.error('[Stories] Get active error:', error);
    res.status(500).json({ error: 'Failed to fetch active stories' });
  }
});

// Get a specific story by ID (only if not expired)
router.get('/:id', requireAuth, async (req, res) => {
  try {
    if (!req.user) return res.status(401).json({ error: 'Authentication required.' });
    const id = String(req.params.id);
    const story = await prisma.story.findUnique({ where: { id } });

    if (!story) {
      return res.status(404).json({ error: 'Story not found' });
    }

    if (story.expiresAt < new Date()) {
      return res.status(410).json({ error: 'Story has expired' });
    }

    // [P3] Konsistensi blocklist juga di jalur by-id (pemegang kunci story
    // dari percakapan lama tetap tidak boleh memantau story pengirim yang
    // memblokirnya).
    // [docs/28 D8] penulis dibuka dari tag ter-seal.
    const authorId = await resolveRoutingUser(story.authorTag);
    if (!authorId) return res.status(404).json({ error: 'Story not found' });

    if (authorId !== req.user.id) {
      const verdict = await isStoryViewAllowed(req.user.id, authorId);
      if (verdict === 'blocked') return res.status(403).json({ error: 'STORY_BLOCKED' });
      if (verdict === 'rate_limited') return res.status(429).json({ error: 'STORY_VIEW_RATE_LIMIT' });
    }

    res.json(toClientStory(story, authorId));
  } catch (error) {
    console.error('[Stories] Get error:', error);
    res.status(500).json({ error: 'Failed to fetch story' });
  }
});

// Delete a story early
router.delete('/:id', requireAuth, async (req, res) => {
  try {
    const id = String(req.params.id);
    const userId = req.user!.id;

    const story = await prisma.story.findUnique({ where: { id } });

    if (!story) {
      return res.status(404).json({ error: 'Story not found' });
    }

    // [docs/28 D8] kepemilikan = tag ter-seal cocok.
    // [2026-10 legacy purge] Cabang pembandingan plaintext (tag = userId) dibuang.
    const myTags = await tagCandidates(userId);
    const isOwner = myTags.includes(story.authorTag);
    if (!isOwner) {
      return res.status(403).json({ error: 'Unauthorized to delete this story' });
    }

    // [AUDIT media purge] Media dulu, baris kemudian. Kalau R2 gagal, story
    // tetap ada dan user bisa mengulang — jangan laporkan sukses sambil
    // meninggalkan blob yang tidak bisa ditemukan lagi.
    if (story.mediaObjectKey) {
      await deleteObjectsAndForget(prisma as unknown as UploadLedgerDb, [story.mediaObjectKey]);
    }

    await prisma.story.delete({ where: { id } });
    res.json({ success: true });
  } catch (error) {
    console.error('[Stories] Delete error:', error);
    res.status(500).json({ error: 'Failed to delete story' });
  }
});

export default router;
