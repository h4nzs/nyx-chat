// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto'
import type { RedisClientType } from 'redis'
import { identityKey } from '../utils/redisIdentity.js'
import { incCounter, RELAY_OPS } from '../utils/metrics.js'

export const UPSTREAM_OWNER_TTL_MS = 30_000
export const WORKER_ALIVE_TTL_MS = 6_000
const WORKER_ALIVE_REFRESH_MS = 2_000
const WORKER_ALIVE_PREFIX = 'upstream_worker:'

export const WORKER_ID = `${process.pid}:${randomUUID().slice(0, 8)}`

export type OwnershipRedis = Pick<RedisClientType, 'eval' | 'set' | 'del'>

const CLAIM_SCRIPT = `
local owner = redis.call('GET', KEYS[1])
if owner and owner ~= ARGV[1] then
  if redis.call('EXISTS', ARGV[3] .. owner) == 1 then
    return 0
  end
end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
-- The claim winner writes its own heartbeat atomically: two workers that
-- boot at the same time must not treat each other as dead just because the heartbeat
-- interval has not run yet.
redis.call('SET', ARGV[3] .. ARGV[1], '1', 'PX', ARGV[4])
return 1
`

const RELEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`

export function upstreamOwnerKey(deviceId: string): string {
  return identityKey('upstream_owner', deviceId)
}

export async function claimUpstreamFrame(
  redis: OwnershipRedis,
  deviceId: string,
  workerId: string = WORKER_ID,
  ttlMs: number = UPSTREAM_OWNER_TTL_MS
): Promise<boolean> {
  try {
    const result = await redis.eval(CLAIM_SCRIPT, {
      keys: [upstreamOwnerKey(deviceId)],
      arguments: [workerId, String(ttlMs), WORKER_ALIVE_PREFIX, String(WORKER_ALIVE_TTL_MS)]
    })
    return Number(result) === 1
  } catch {
    // A claim failure must drop the frame, not run it on every worker.
    incCounter(RELAY_OPS, { op: 'claim', result: 'error' })
    console.warn('[UpstreamOwnership] Claim script failed — dropping frame')
    return false
  }
}

export async function releaseUpstreamOwner(
  redis: OwnershipRedis,
  deviceId: string,
  workerId: string = WORKER_ID
): Promise<void> {
  try {
    await redis.eval(RELEASE_SCRIPT, {
      keys: [upstreamOwnerKey(deviceId)],
      arguments: [workerId]
    })
  } catch {}
}

let heartbeat: NodeJS.Timeout | null = null

export function startUpstreamLiveness(redis: OwnershipRedis, workerId: string = WORKER_ID): void {
  if (heartbeat) return
  const beat = (): void => {
    void redis
      .set(`${WORKER_ALIVE_PREFIX}${workerId}`, '1', { PX: WORKER_ALIVE_TTL_MS })
      .catch(() => {})
  }
  beat()
  heartbeat = setInterval(beat, WORKER_ALIVE_REFRESH_MS)
  heartbeat.unref()
}

export async function stopUpstreamLiveness(
  redis: OwnershipRedis,
  workerId: string = WORKER_ID
): Promise<void> {
  if (heartbeat) {
    clearInterval(heartbeat)
    heartbeat = null
  }
  try {
    await redis.del(`${WORKER_ALIVE_PREFIX}${workerId}`)
  } catch {}
}
