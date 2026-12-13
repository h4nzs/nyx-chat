// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [AUDIT message authz] Dedicated bucket for the REST `POST /api/messages` path.
 *
 * This route used to be covered only by the per-IP `generalLimiter` (300/15 min),
 * far looser than the realtime path (120/min per account). Without its own
 * bucket one account could flood inserts + fan-out over REST at a rate that is
 * never allowed over WebTransport/WSS.
 *
 * The Redis key uses an HMAC tag (not a userId), following the same privacy rule
 * as every other limiter. A dead Redis reports `unavailable` rather than a
 * verdict: the message route decides per account (verified accounts keep the
 * availability-first behaviour, unverified ones fail closed) while receipt,
 * presence and history callers keep the fail-open wrapper.
 */

import type { RedisClientType } from 'redis'
import { identityTag } from './redisIdentity.js'

export const REST_CHAT_RATE_LIMIT = { limit: 120, windowSeconds: 60 } as const

/**
 * [docs/44 A] Receipt batches get their own bucket. They share the transport
 * with message sends but must never spend the send budget: a reader who scrolls
 * a long chat acknowledges many messages at once.
 */
export const REST_RECEIPT_RATE_LIMIT = { limit: 120, windowSeconds: 60 } as const

/**
 * `limited` = over budget, `allowed` = counted and within budget,
 * `unavailable` = Redis could not answer (no verdict was recorded).
 */
export type RestChatRateLimitVerdict = 'allowed' | 'limited' | 'unavailable'

const RATE_LIMIT_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return current
`

export async function checkRestChatRateLimit(
  redis: RedisClientType,
  userId: string,
  limit: number = REST_CHAT_RATE_LIMIT.limit,
  windowSeconds: number = REST_CHAT_RATE_LIMIT.windowSeconds,
  scope: string = 'chat'
): Promise<RestChatRateLimitVerdict> {
  const bucket = Math.floor(Date.now() / (windowSeconds * 1000))
  const key = `rl:chat-rest:${scope}:${identityTag(userId)}:${bucket}`
  try {
    const count = Number(await redis.eval(RATE_LIMIT_LUA, {
      keys: [key],
      arguments: [String(windowSeconds)],
    }))
    return count <= limit ? 'allowed' : 'limited'
  } catch {
    return 'unavailable'
  }
}

/**
 * Availability-first wrapper: only an explicit over-budget answer blocks.
 * Used where a Redis outage must not take chat down (receipts, presence,
 * history); the message send route uses `checkRestChatRateLimit` directly so it
 * can fail closed for unverified accounts.
 */
export async function consumeRestChatRateLimit(
  redis: RedisClientType,
  userId: string,
  limit: number = REST_CHAT_RATE_LIMIT.limit,
  windowSeconds: number = REST_CHAT_RATE_LIMIT.windowSeconds,
  scope: string = 'chat'
): Promise<boolean> {
  return (await checkRestChatRateLimit(redis, userId, limit, windowSeconds, scope)) !== 'limited'
}
