// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Sealing hides the endpoint but does not prove anyone can receive there.

import { createHash, randomBytes } from 'node:crypto'

export const PUSH_CHALLENGE_TTL_SECONDS = 5 * 60

export const PUSH_CHALLENGE_BYTES = 32

export interface PushChallengeStore {
  set(key: string, value: string, options: { EX: number }): Promise<unknown>
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>
}

const CONSUME_CHALLENGE_SCRIPT = `
local stored = redis.call('GET', KEYS[1])
if stored == ARGV[1] then
  redis.call('DEL', KEYS[1])
  return 1
end
return 0
`

export function pushChallengeKey(deviceId: string, endpointSealed: string): string {
  const tag = createHash('sha256').update(`${deviceId}\n${endpointSealed}`).digest('hex')
  return `push:challenge:${tag}`
}

export async function createPushChallenge(
  store: PushChallengeStore,
  opts: { deviceId: string; endpointSealed: string }
): Promise<string | null> {
  if (!opts.deviceId || !opts.endpointSealed) return null
  const challenge = randomBytes(PUSH_CHALLENGE_BYTES).toString('hex')
  try {
    await store.set(pushChallengeKey(opts.deviceId, opts.endpointSealed), challenge, {
      EX: PUSH_CHALLENGE_TTL_SECONDS
    })
    return challenge
  } catch {
    return null
  }
}

export async function consumePushChallenge(
  store: PushChallengeStore,
  opts: { deviceId: string; endpointSealed: string; challenge: string }
): Promise<boolean> {
  if (!opts.deviceId || !opts.endpointSealed || !opts.challenge) return false
  const key = pushChallengeKey(opts.deviceId, opts.endpointSealed)
  try {
    const result = await store.eval(CONSUME_CHALLENGE_SCRIPT, {
      keys: [key],
      arguments: [opts.challenge]
    })
    return Number(result) === 1
  } catch {
    return false
  }
}
