// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// Sealing hides the endpoint but does not prove anyone can receive there.

import { createHash, randomBytes } from 'node:crypto';
import { safeEqualStrings } from './validate.js';

export const PUSH_CHALLENGE_TTL_SECONDS = 5 * 60;

export const PUSH_CHALLENGE_BYTES = 32;

export interface PushChallengeStore {
  set(key: string, value: string, options: { EX: number }): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<unknown>;
}

export function pushChallengeKey(deviceId: string, endpointSealed: string): string {
  const tag = createHash('sha256').update(`${deviceId}\n${endpointSealed}`).digest('hex');
  return `push:challenge:${tag}`;
}

export async function createPushChallenge(
  store: PushChallengeStore,
  opts: { deviceId: string; endpointSealed: string },
): Promise<string | null> {
  if (!opts.deviceId || !opts.endpointSealed) return null;
  const challenge = randomBytes(PUSH_CHALLENGE_BYTES).toString('hex');
  try {
    await store.set(pushChallengeKey(opts.deviceId, opts.endpointSealed), challenge, {
      EX: PUSH_CHALLENGE_TTL_SECONDS,
    });
    return challenge;
  } catch {
    return null;
  }
}

export async function consumePushChallenge(
  store: PushChallengeStore,
  opts: { deviceId: string; endpointSealed: string; challenge: string },
): Promise<boolean> {
  if (!opts.deviceId || !opts.endpointSealed || !opts.challenge) return false;
  const key = pushChallengeKey(opts.deviceId, opts.endpointSealed);
  try {
    const stored = await store.get(key);
    if (!stored || !safeEqualStrings(stored, opts.challenge)) return false;
    await store.del(key);
    return true;
  } catch {
    return false;
  }
}
