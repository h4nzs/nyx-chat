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
}

export const DAILY_COUNTER_TTL_SECONDS = 86400

// Answers -1 at the limit. Checking and incrementing in one script means a refusal
// leaves no unit behind, so only a passing create spends the day's budget.
export async function reserveDailyCounter(redis: DailyCounterRedis, key: string, limit: number): Promise<number> {
  return Number(await redis.eval(`
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
if current >= tonumber(ARGV[1]) then
  return -1
end
local next = redis.call('INCR', KEYS[1])
if next == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[2])
end
return next
`, { keys: [key], arguments: [String(limit), String(DAILY_COUNTER_TTL_SECONDS)] }))
}

// Gives the unit back only while the counter still holds the value this request
// took: a later unit must stay counted, and an expired key must never go to -1.
export async function releaseDailyCounter(redis: DailyCounterRedis, key: string, reserved: number): Promise<void> {
  try {
    await redis.eval(`
local current = redis.call('GET', KEYS[1])
if current and tonumber(current) == tonumber(ARGV[1]) then
  redis.call('DECR', KEYS[1])
end
return 1
`, { keys: [key], arguments: [String(reserved)] })
  } catch {
    // A unit left behind costs the creator one chat; a throw here would hide the create error.
  }
}
