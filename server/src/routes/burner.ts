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
import { requireAuth } from '../middleware/auth.js';
import { generalLimiter } from '../middleware/rateLimiter.js';
import { ApiError } from '../utils/errors.js';
import { identityTag } from '../utils/redisIdentity.js';
import {
  BURNER_HOST_TTL_SECONDS,
  burnerHostKey,
  burnerTerminatedKey,
  isValidBurnerRoomId,
  newBurnerRoomId,
} from '../utils/burnerRooms.js';

const router = Router();

/**
 * [AUDIT PASS 16] Buat room burner di server.
 *
 * Sebelumnya room id dibuat di klien dan dibawa di link, jadi server tidak
 * punya cara membedakan host dari guest: siapa pun yang memegang link bisa
 * mengirim `burner:destroy`. Sekarang id lahir di server dan host diikat lewat
 * `identityTag` (tanpa userId mentah di Redis). Destroy fail-closed bila baris
 * host tidak ada.
 */
router.post('/rooms', requireAuth, generalLimiter, async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.');
    const roomId = newBurnerRoomId();
    await redisClient.set(burnerHostKey(roomId), identityTag(req.user.id), {
      EX: BURNER_HOST_TTL_SECONDS,
    });
    res.status(201).json({ roomId });
  } catch (e) {
    next(e);
  }
});

router.get('/:roomId/status', requireAuth, async (req, res, next) => {
  try {
    const { roomId } = req.params;
    if (!isValidBurnerRoomId(roomId)) throw new ApiError(400, 'Invalid burner room id');

    const terminated = (await redisClient.exists(burnerTerminatedKey(roomId))) === 1;
    res.json({ roomId, terminated });
  } catch (e) {
    next(e);
  }
});

export default router;
