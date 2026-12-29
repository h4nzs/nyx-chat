// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { identityTag } from './redisIdentity.js'

export const UPLOAD_BYTE_QUOTA_DEFAULT_BYTES = 5 * 1024 ** 3
export const UPLOAD_BYTE_QUOTA_WINDOW_SECONDS = 60 * 60

export interface UploadQuotaRedis {
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>
}

export function uploadByteQuotaConfig(env: NodeJS.ProcessEnv = process.env): {
  bytes: number
  windowSeconds: number
} {
  const configured = Number(env.UPLOAD_BYTE_QUOTA_BYTES)
  const bytes =
    Number.isFinite(configured) && configured > 0
      ? Math.trunc(configured)
      : UPLOAD_BYTE_QUOTA_DEFAULT_BYTES
  const configuredWindow = Number(env.UPLOAD_BYTE_QUOTA_WINDOW_SECONDS)
  const windowSeconds =
    Number.isFinite(configuredWindow) && configuredWindow > 0
      ? Math.trunc(configuredWindow)
      : UPLOAD_BYTE_QUOTA_WINDOW_SECONDS
  return { bytes, windowSeconds }
}

export function uploadByteQuotaKey(userId: string): string {
  return `rl:upload-bytes:${identityTag(userId)}`
}

// Check and add in one script: a refused request leaves no bytes behind.
const UPLOAD_BYTES_LUA = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
local requested = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
if current + requested > limit then
  return -1
end
local next = redis.call('INCRBY', KEYS[1], requested)
if next == requested then
  redis.call('EXPIRE', KEYS[1], ARGV[3])
end
return next
`

export type UploadQuotaVerdict = 'allowed' | 'limited' | 'unavailable'

export async function reserveUploadBytes(
  redis: UploadQuotaRedis,
  userId: string,
  bytes: number,
  options: { limitBytes?: number; windowSeconds?: number } = {}
): Promise<UploadQuotaVerdict> {
  if (!Number.isFinite(bytes) || bytes <= 0) return 'limited'
  const config = uploadByteQuotaConfig()
  const limitBytes = options.limitBytes ?? config.bytes
  const windowSeconds = options.windowSeconds ?? config.windowSeconds
  try {
    const result = Number(
      await redis.eval(UPLOAD_BYTES_LUA, {
        keys: [uploadByteQuotaKey(userId)],
        arguments: [String(Math.trunc(bytes)), String(limitBytes), String(windowSeconds)]
      })
    )
    return result < 0 ? 'limited' : 'allowed'
  } catch {
    return 'unavailable'
  }
}
