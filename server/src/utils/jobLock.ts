// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// One holder per job: pm2 runs cron in every worker.

import { randomUUID } from 'node:crypto'
import { redisClient } from '../lib/redis.js'

export type JobLockOutcome = 'ran' | 'busy' | 'unavailable'

export interface JobLockRedis {
  set (key: string, value: string, options: { NX: true; EX: number }): Promise<string | null>
  eval (script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>
}

export interface JobLockDeps {
  redis?: JobLockRedis
  log?: (message: string) => void
  token?: () => string
}

const RELEASE_SCRIPT = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1])
end
return 0
`

export async function runWithJobLock (
  name: string,
  ttlSeconds: number,
  run: () => Promise<void>,
  deps: JobLockDeps = {}
): Promise<JobLockOutcome> {
  const redis = deps.redis ?? (redisClient as unknown as JobLockRedis)
  const log = deps.log ?? ((message: string) => console.warn(message))
  const key = `job:${name}`
  const token = (deps.token ?? randomUUID)()

  let acquired: string | null
  try {
    acquired = await redis.set(key, token, { NX: true, EX: ttlSeconds })
  } catch (error) {
    log(`[job:${name}] dilewati: kunci Redis tidak bisa diambil (${(error as Error).message})`)
    return 'unavailable'
  }
  if (acquired !== 'OK') return 'busy'

  try {
    await run()
  } finally {
    try {
      await redis.eval(RELEASE_SCRIPT, { keys: [key], arguments: [token] })
    } catch (error) {
      log(`[job:${name}] kunci tidak bisa dilepas (${(error as Error).message}) — menunggu TTL`)
    }
  }
  return 'ran'
}
