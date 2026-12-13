// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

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

router.post('/rooms', requireAuth, generalLimiter, async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.');

    const host = parseBurnerHostInput(req.body);
    if (!host) throw new ApiError(400, 'deviceId and pqPk are required.');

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
