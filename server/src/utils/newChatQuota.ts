// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 §44.23 N1] New 1:1 chats are limited per pair, for every account.
 *
 * The existing daily quota only applies to unverified accounts (`sandbox:newchat`).
 * A verified account could therefore create unlimited 1:1 conversations with one
 * target: each write emits `conversation:new` and a `MessageRequest`, so the
 * target's chat list can be flooded without the request feature ever helping.
 *
 * The key uses peppered tags on BOTH sides, so Redis holds no raw account ids and
 * one target's counter cannot be enumerated from another's.
 */

import { identityTag } from './redisIdentity.js'

/** Same pair, both directions, per day. Generous for people, too slow for a flood. */
export const NEW_CHAT_PAIR_DAILY_LIMIT = 3

/** UTC day, matching `sandbox:newchat`. */
export function newChatPairKey(creatorId: string, targetId: string, day: string): string {
  return `rl:newchat-pair:${identityTag(creatorId)}:${identityTag(targetId)}:${day}`
}

/** UTC day string used by the creation quota (`YYYY-MM-DD`). */
export function newChatDay(now: Date = new Date()): string {
  return now.toISOString().split('T')[0]!
}

/** The part of Redis these counters need (node-redis eval/decr). */
export type DailyCounterRedis = {
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>
  decr(key: string): Promise<unknown>
}

/** Counter lifetime: one UTC day, matching the day in the key. */
export const DAILY_COUNTER_TTL_SECONDS = 86400

/**
 * Take one unit from a daily counter and return the new count.
 *
 * Atomic INCR+EXPIRE (Lua) keeps the key from living forever if the process dies
 * between the two calls. Call `releaseDailyCounter` when the request is then
 * rejected, so only creations that really pass spend the budget.
 */
export async function reserveDailyCounter(redis: DailyCounterRedis, key: string): Promise<number> {
  return Number(await redis.eval(`
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return current
`, { keys: [key], arguments: [String(DAILY_COUNTER_TTL_SECONDS)] }))
}

/**
 * Give back a unit taken by `reserveDailyCounter`.
 *
 * Best effort: a rollback must never turn the original error into a different
 * one, so a Redis failure here is ignored. Returns false in that case.
 */
export async function releaseDailyCounter(redis: DailyCounterRedis, key: string): Promise<boolean> {
  try {
    await redis.decr(key)
    return true
  } catch {
    return false
  }
}
