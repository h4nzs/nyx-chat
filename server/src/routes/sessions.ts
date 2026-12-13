// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
import { Router } from 'express'
import { prisma } from '../lib/prisma.js'
import { requireAuth } from '../middleware/auth.js'
import { emitEventToUser, sendJsonToUser } from '../network/redisBridge.js';
import { TransportOpCode } from '@nyx/shared';
import { ApiError } from '../utils/errors.js'
import { verifyTypedToken } from '../utils/jwt.js'
import { redisClient } from '../lib/redis.js'
import { openAtRest } from '../utils/atRestSecrets.js'
import { revokeSessionFamily, type SessionRevocationDb } from '../utils/sessionRevocation.js'
import { revokeConversationTokens } from '../utils/routingIdentity.js'

const router: Router = Router()

router.get('/', requireAuth, async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')

    let currentJti: string | null = null
    try {
      const payload = verifyTypedToken(String(req.cookies?.rt || ''), ['refresh'])
      if (payload && typeof payload === 'object' && 'jti' in payload && typeof payload.jti === 'string') {
        currentJti = payload.jti
      }
    } catch (_e) {
    }

    const userDevices = await prisma.device.findMany({
      where: { userId: req.user.id },
      select: { id: true, nameSealed: true }
    });

    const deviceIds = userDevices.map(d => d.id);

    const sessions = await prisma.refreshToken.findMany({
      where: {
        deviceId: { in: deviceIds },
        revokedAt: null // Only show active sessions
      },
      orderBy: {
        lastUsedAt: 'desc'
      }
    })
    
    const parsedSessions = await Promise.all(sessions.map(async s => {
      const dbDevice = userDevices.find(d => d.id === s.deviceId);
      const deviceName = (await openAtRest(dbDevice?.nameSealed)) || 'Unknown Device';

      return {
        id: s.id,
        jti: s.jti,
        deviceId: s.deviceId,
        deviceName,
        ipAddress: 'Hidden for privacy',
        isCurrent: s.jti === currentJti,
        deviceInfo: deviceName,
        lastUsedAt: s.lastUsedAt,
        createdAt: s.createdAt
      }
    }))

    res.json({ sessions: parsedSessions })
  } catch (e) {
    next(e)
  }
})

// Revoke a specific session (remote logout)
router.delete('/:jti', requireAuth, async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const { jti } = req.params
    const userId = req.user.id

    const revocation = await revokeSessionFamily(
      prisma as unknown as SessionRevocationDb,
      { jti: String(jti), userId },
      async (tokenJti, ttlSeconds) => {
        await redisClient.setEx(`revoked_jti:${tokenJti}`, ttlSeconds, '1').catch(() => {});
      }
    );
    
    await revokeConversationTokens(prisma, userId).catch((e: unknown) => {
      console.error('[sessions] failed to bump conversation token epochs:', e)
      return 0
    });

    try {
      await emitEventToUser(
        userId,
        'force_logout',
        { jti, deviceId: revocation.deviceId },
        revocation.deviceId ?? undefined,
      );
      await sendJsonToUser(userId, TransportOpCode.KICK, { deviceId: revocation.deviceId }, false, revocation.deviceId ?? undefined);
    } catch (err) {
      console.error("[Session] Failed to send KICK or force_logout:", err)
    }

    res.status(204).send()
  } catch (e) {
    next(e)
  }
})

export default router
