// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// The key uses peppered tags on both sides, so Redis holds no raw account ids.

import { identityTag } from './redisIdentity.js'

export const NEW_CHAT_PAIR_DAILY_LIMIT = 3

export function newChatPairKey(creatorId: string, targetId: string, day: string): string {
  return `rl:newchat-pair:${identityTag(creatorId)}:${identityTag(targetId)}:${day}`
}

export function newChatDay(now: Date = new Date()): string {
  return now.toISOString().split('T')[0]!
}

export type DailyCounterRedis = {
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>
  decr(key: string): Promise<unknown>
}

export const DAILY_COUNTER_TTL_SECONDS = 86400

export async function reserveDailyCounter(redis: DailyCounterRedis, key: string): Promise<number> {
  return Number(await redis.eval(`
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return current
`, { keys: [key], arguments: [String(DAILY_COUNTER_TTL_SECONDS)] }))
}

export async function releaseDailyCounter(redis: DailyCounterRedis, key: string): Promise<boolean> {
  try {
    await redis.decr(key)
    return true
  } catch {
    return false
  }
}
