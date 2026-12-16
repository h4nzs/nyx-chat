// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { Router } from 'express'
import { prisma } from '../lib/prisma.js'
import { requireAuth } from '../middleware/auth.js'
import { ApiError } from '../utils/errors.js'
import { relaySessionKeys } from '../utils/sessionKeys.js'
import {
  authorizeSessionKeyRelay,
  type SessionKeyRelayGuardDb
} from '../utils/sessionKeyRelayGuard.js'

const router: Router = Router()
router.use(requireAuth)

router.get('/:conversationId/devices/:deviceId', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const { conversationId, deviceId } = req.params

    const device = await prisma.device.findFirst({
      where: { id: deviceId, userId: req.user.id }
    })

    if (!device) {
      throw new ApiError(403, 'Device not found or unauthorized.')
    }

    const sessionKeys = await prisma.sessionKey.findMany({
      where: { conversationId, deviceId },
      select: { sessionId: true, encryptedKey: true, initiatorCiphertexts: true },
      orderBy: { createdAt: 'asc' }
    })

    const formattedKeys = sessionKeys.map((sk) => ({
      sessionId: sk.sessionId,
      encryptedKey: Buffer.from(sk.encryptedKey).toString('base64url'),
      initiatorCiphertexts: sk.initiatorCiphertexts
        ? Buffer.from(sk.initiatorCiphertexts).toString('base64url')
        : null
    }))

    res.json(formattedKeys)
  } catch (error) {
    next(error)
  }
})

router.post('/:conversationId/ratchet', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const { conversationId } = req.params
    const { sessionId, keys } = req.body as { sessionId: unknown; keys: unknown }

    const conversation = await prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { id: true }
    })

    if (!conversation) {
      throw new ApiError(404, 'Conversation not found')
    }

    const decision = await authorizeSessionKeyRelay(prisma as unknown as SessionKeyRelayGuardDb, {
      conversationId,
      callerId: req.user.id,
      sessionId,
      keys
    })
    if (!decision.ok) {
      throw new ApiError(decision.status, decision.error)
    }

    await relaySessionKeys(conversationId, sessionId as string, decision.keys)

    res.status(201).json({
      ok: true,
      sessionId
    })
  } catch (error) {
    next(error)
  }
})

export default router
