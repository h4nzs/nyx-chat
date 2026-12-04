// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * Status room burner (Burner Chat / halaman `/drop`).
 *
 * Kenapa endpoint ini ada: destroy hanya disiarkan sebagai event realtime
 * (`burner:terminated`) ke anggota room. Kalau guest sedang offline, belum
 * bergabung, atau identitas guest-nya berganti setelah reload, event itu tidak
 * pernah sampai — dan halaman `/drop` sama sekali tidak punya cara bertanya
 * "room ini masih hidup?". Akibatnya guest bisa duduk di room yang sudah
 * dihancurkan host, bahkan setelah refresh. Status ini memberi gerbang yang
 * tidak bergantung pada kehadiran socket saat destroy terjadi.
 *
 * Pengetahuan yang dibocorkan minimal: hanya `terminated: true|false` untuk
 * room id yang diminta. Tidak ada isi pesan, kunci, atau daftar anggota.
 */
import { Router } from 'express';
import { redisClient } from '../lib/redis.js';
import { prisma } from '../lib/prisma.js';
import { requireAuth } from '../middleware/auth.js';
import { generalLimiter } from '../middleware/rateLimiter.js';
import { ApiError } from '../utils/errors.js';
import {
  BURNER_HOST_TTL_SECONDS,
  burnerHostKey,
  burnerTerminatedKey,
  decodeBurnerHost,
  encodeBurnerHost,
  isValidBurnerRoomId,
  newBurnerRoomId,
  parseBurnerHostInput,
  toBurnerHostStatus,
} from '../utils/burnerRooms.js';

const router = Router();

/**
 * [AUDIT PASS 16] Buat room burner di server.
 *
 * Sebelumnya room id dibuat di klien dan dibawa di link, jadi server tidak
 * punya cara membedakan host dari guest: siapa pun yang memegang link bisa
 * mengirim `burner:destroy`.
 *
 * Sekarang id lahir di server DAN identitas host ikut disimpan di sini: userId
 * dari sesi (bukan dari body), deviceId + kunci publik dari body setelah
 * dibuktikan milik akun itu. Akibatnya `burner:send` tidak lagi memakai
 * `hostUserId` kiriman guest, dan guest bisa membandingkan kunci di link dengan
 * yang tersimpan server (lihat `GET /:roomId/status`).
 */
router.post('/rooms', requireAuth, generalLimiter, async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.');

    const host = parseBurnerHostInput(req.body);
    if (!host) throw new ApiError(400, 'deviceId and pqPk are required.');

    // Perangkat harus milik akun ini. Tanpa pemeriksaan ini room bisa diikat ke
    // perangkat akun lain, dan guest akan mengenkripsi ke kunci yang bukan milik
    // host yang mereka lihat di link.
    const device = await prisma.device.findFirst({
      where: { id: host.deviceId, userId: req.user.id },
      select: { id: true },
    });
    if (!device) throw new ApiError(403, 'Device does not belong to this account.');

    const roomId = newBurnerRoomId();
    await redisClient.set(
      burnerHostKey(roomId),
      await encodeBurnerHost({ userId: req.user.id, ...host }),
      { EX: BURNER_HOST_TTL_SECONDS }
    );
    res.status(201).json({ roomId });
  } catch (e) {
    next(e);
  }
});

/**
 * Status room + ikatan host. `host` mengembalikan nilai yang SAMA dengan yang
 * sudah dibawa link (userId + deviceId + kunci publik), jadi guest bisa menolak
 * link yang identitasnya tidak cocok dengan room di server. `userId` ikut
 * dikembalikan karena link juga membawanya; tanpa pembanding ini penyerang bisa
 * membuat room dengan kunci miliknya lalu menempelkan userId korban di link.
 * Baris host hilang/kedaluwarsa → `host: null` (pemanggil fail-closed).
 */
router.get('/:roomId/status', requireAuth, async (req, res, next) => {
  try {
    const { roomId } = req.params;
    if (!isValidBurnerRoomId(roomId)) throw new ApiError(400, 'Invalid burner room id');

    const terminated = (await redisClient.exists(burnerTerminatedKey(roomId))) === 1;
    const bundle = await decodeBurnerHost(await redisClient.get(burnerHostKey(roomId)));
    res.json({
      roomId,
      terminated,
      host: toBurnerHostStatus(bundle),
    });
  } catch (e) {
    next(e);
  }
});

export default router;
