// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// checkRateLimit fails open on Redis errors; an unhandled rejection used to crash the process.
// Login/logout invalidates the 60 s active-device cache across instances.

import { sanitizeForLog } from './logger.js'
import { identityKey } from './redisIdentity.js'

export const RATE_LIMIT_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return current
`

export interface EvalLikeClient {
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>
}

export type CheckRateLimit = (
  userId: string,
  event: string,
  limit: number,
  windowSeconds: number
) => Promise<boolean>

export function rateLimitKey(userId: string, event: string): string {
  return `${identityKey('rate_limit:socket', userId)}:${event}`
}

export function createCheckRateLimit(client: EvalLikeClient): CheckRateLimit {
  return async function checkRateLimit(userId, event, limit, windowSeconds) {
    const key = rateLimitKey(userId, event)
    try {
      const result = await client.eval(RATE_LIMIT_LUA, {
        keys: [key],
        arguments: [String(windowSeconds)]
      })
      const current = Number(result)
      if (!Number.isFinite(current) || current < 0) return true
      return current <= limit
    } catch (err) {
      console.error(
        `[RateLimit] Redis eval failed (fail-open) for event ${sanitizeForLog(event)} / user ${sanitizeForLog(userId)}:`,
        err
      )
      return true
    }
  }
}

export interface PublishLikeClient {
  publish(channel: string, message: string): Promise<unknown>
}

export const DEVICE_CACHE_INVALIDATE_CHANNEL = 'nyx:device-cache-invalidate'

export async function invalidateActiveDeviceCache(
  userId: string,
  publisher: PublishLikeClient
): Promise<void> {
  try {
    await publisher.publish(DEVICE_CACHE_INVALIDATE_CHANNEL, JSON.stringify({ userId }))
  } catch (err) {
    console.error(
      `[RedisResilience] Failed to send active-device invalidation for ${sanitizeForLog(userId)}:`,
      err
    )
  }
}
