// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [AUDIT message authz] Bucket khusus jalur REST `POST /api/messages`.
 *
 * Rute ini sebelumnya hanya dilindungi `generalLimiter` per IP (300/15 menit),
 * jauh lebih longgar daripada jalur realtime (120/menit per akun). Tanpa bucket
 * sendiri, satu akun bisa membanjiri insert + fan-out lewat REST dengan laju
 * yang tidak pernah diizinkan di WebTransport/WSS.
 *
 * Kunci Redis memakai tag HMAC (bukan userId), mengikuti aturan privasi yang
 * sama dengan limiter lain. Redis mati → fail-open (ketersediaan lebih dulu),
 * paritas dengan `createCheckRateLimit` di jalur realtime.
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

const RATE_LIMIT_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return current
`

export async function consumeRestChatRateLimit(
  redis: RedisClientType,
  userId: string,
  limit: number = REST_CHAT_RATE_LIMIT.limit,
  windowSeconds: number = REST_CHAT_RATE_LIMIT.windowSeconds,
  scope: string = 'chat'
): Promise<boolean> {
  const bucket = Math.floor(Date.now() / (windowSeconds * 1000))
  const key = `rl:chat-rest:${scope}:${identityTag(userId)}:${bucket}`
  try {
    const count = Number(await redis.eval(RATE_LIMIT_LUA, {
      keys: [key],
      arguments: [String(windowSeconds)],
    }))
    return count <= limit
  } catch {
    return true
  }
}
