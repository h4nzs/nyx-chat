// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth.js'
import { prisma } from '../lib/prisma.js'
import { redisClient } from '../lib/redis.js'
import { zodValidate } from '../utils/validate.js'
import { identityKey } from '../utils/redisIdentity.js'
import {
  ensureCallRelayToken,
  isCallRelayToken,
  knownCallPeerIds,
  resolveCallRelayToken,
  type CallRelayUserDb
} from '../utils/callRelayTokens.js'
import type { AuthJwtPayload } from '@nyx/shared'

const router = Router()

// Peer cap per request: a group mesh call has a hard size bound.
export const MAX_CALL_TOKEN_PEERS = 32

// Cap on tokens resolved in one request.
export const MAX_CALL_TOKEN_RESOLVE = 64

const issueSchema = z.object({
  userIds: z.array(z.string().min(1).max(64)).max(MAX_CALL_TOKEN_PEERS).optional()
})

const resolveSchema = z.object({
  tokens: z.array(z.string().min(1).max(128)).max(MAX_CALL_TOKEN_RESOLVE)
})

async function activeDeviceOf(userId: string): Promise<string | null> {
  const deviceId = await redisClient.get(identityKey('active_device', userId)).catch(() => null)
  return typeof deviceId === 'string' && deviceId ? deviceId : null
}

router.post(
  '/',
  requireAuth,
  zodValidate({ body: issueSchema }),
  async (req: Request, res: Response): Promise<unknown> => {
    const auth = req.user as AuthJwtPayload
    const body = req.body as z.infer<typeof issueSchema>

    const self = await ensureCallRelayToken(redisClient, {
      userId: auth.id,
      deviceId:
        typeof auth.deviceId === 'string' && auth.deviceId
          ? auth.deviceId
          : await activeDeviceOf(auth.id)
    })

    const requested = await knownCallPeerIds(
      prisma as unknown as CallRelayUserDb,
      auth.id,
      [...new Set(body.userIds ?? [])].filter((peerId) => peerId !== auth.id)
    )
    const peers: Record<string, string> = Object.fromEntries(
      await Promise.all(
        requested.map(
          async (peerId) =>
            [
              peerId,
              await ensureCallRelayToken(redisClient, {
                userId: peerId,
                deviceId: await activeDeviceOf(peerId)
              })
            ] as const
        )
      )
    )

    return res.json({ self, peers })
  }
)

router.post(
  '/resolve',
  requireAuth,
  zodValidate({ body: resolveSchema }),
  async (req: Request, res: Response): Promise<unknown> => {
    const body = req.body as z.infer<typeof resolveSchema>
    const users: Record<string, string | null> = {}

    for (const token of Array.from(new Set(body.tokens))) {
      if (!isCallRelayToken(token)) {
        users[token] = null
        continue
      }
      const session = await resolveCallRelayToken(redisClient, token)
      users[token] = session ? session.userId : null
    }

    return res.json({ users })
  }
)

export default router
