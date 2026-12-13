// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import type { RedisClientType } from 'redis'
import { identityTag } from './redisIdentity.js'

export const REST_CHAT_RATE_LIMIT = { limit: 120, windowSeconds: 60 } as const

export const REST_RECEIPT_RATE_LIMIT = { limit: 120, windowSeconds: 60 } as const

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

export async function consumeRestChatRateLimit(
  redis: RedisClientType,
  userId: string,
  limit: number = REST_CHAT_RATE_LIMIT.limit,
  windowSeconds: number = REST_CHAT_RATE_LIMIT.windowSeconds,
  scope: string = 'chat'
): Promise<boolean> {
  return (await checkRestChatRateLimit(redis, userId, limit, windowSeconds, scope)) !== 'limited'
}
