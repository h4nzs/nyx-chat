// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/30 §30.9 WS-E(2)] Call relay address issuer.
 *
 * Two operations, both `requireAuth`:
 *
 *   POST /api/call-tokens           → `{ self, peers }`  (my relay address plus
 *                                     the relay addresses of the peers I target)
 *   POST /api/call-tokens/resolve   → `{ users }`        (incoming token → userId,
 *                                     so the receiver knows who is calling)
 *
 * What this endpoint deliberately does NOT do: return a userId for a token, or a
 * token for a userId, without authentication. The body only carries ids the
 * caller already knows (for example from the conversation list), and the
 * addresses returned are random values — so the endpoint cannot be used for
 * enumeration.
 *
 * [AUDIT 2026-12-08] Peer ids are client input and are now checked against real
 * accounts before a token is minted. Without that check any authenticated caller
 * could allocate two 12-hour Redis keys per id (`callrelay:tok:*` plus
 * `callrelay:user:*`) for ids that do not exist; the general limiter is per IP,
 * so repeated requests grew Redis without bound while signaling to those ids
 * could never succeed.
 */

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
  type CallRelayUserDb,
} from '../utils/callRelayTokens.js'
import type { AuthJwtPayload } from '@nyx/shared'

const router = Router()

/** Peer cap per request (a group mesh call has a hard size bound). */
export const MAX_CALL_TOKEN_PEERS = 32

/** Cap on tokens that may be resolved in one request. */
export const MAX_CALL_TOKEN_RESOLVE = 64

const issueSchema = z.object({
  userIds: z.array(z.string().min(1).max(64)).max(MAX_CALL_TOKEN_PEERS).optional(),
})

const resolveSchema = z.object({
  tokens: z.array(z.string().min(1).max(128)).max(MAX_CALL_TOKEN_RESOLVE),
})

/**
 * Active peer device from Redis (when known). Used so the relay address points
 * at the device that is actually signed in; `null` → the sidecar forwards to
 * every device of that user (previous behaviour).
 */
async function activeDeviceOf(userId: string): Promise<string | null> {
  const deviceId = await redisClient.get(identityKey('active_device', userId)).catch(() => null)
  return typeof deviceId === 'string' && deviceId ? deviceId : null
}

router.post('/', requireAuth, zodValidate({ body: issueSchema }), async (req: Request, res: Response): Promise<unknown> => {
  const auth = req.user as AuthJwtPayload
  const body = req.body as z.infer<typeof issueSchema>

  const self = await ensureCallRelayToken(redisClient, {
    userId: auth.id,
    deviceId: typeof auth.deviceId === 'string' && auth.deviceId ? auth.deviceId : await activeDeviceOf(auth.id),
  })

  // Only real accounts get a relay address: unknown ids would allocate Redis
  // keys for principals that can never receive the signal (see the file header).
  const requested = await knownCallPeerIds(
    prisma as unknown as CallRelayUserDb,
    [...new Set(body.userIds ?? [])].filter((peerId) => peerId !== auth.id),
  )
  // [audit] Peers are independent: one Promise.all instead of three sequential
  // Redis round trips per peer (up to 96 for a 32-peer mesh call).
  const peers: Record<string, string> = Object.fromEntries(await Promise.all(
    requested.map(async (peerId) => [peerId, await ensureCallRelayToken(redisClient, {
      userId: peerId,
      deviceId: await activeDeviceOf(peerId),
    })] as const),
  ))

  return res.json({ self, peers })
})

router.post('/resolve', requireAuth, zodValidate({ body: resolveSchema }), async (req: Request, res: Response): Promise<unknown> => {
  const body = req.body as z.infer<typeof resolveSchema>
  const users: Record<string, string | null> = {}

  // A malformed token answers `null` (not an error) so the client can process a
  // batch of relay packets that arrived together without leaking why.
  for (const token of Array.from(new Set(body.tokens))) {
    if (!isCallRelayToken(token)) {
      users[token] = null
      continue
    }
    const session = await resolveCallRelayToken(redisClient, token)
    users[token] = session ? session.userId : null
  }

  return res.json({ users })
})

export default router
