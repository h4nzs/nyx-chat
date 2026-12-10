// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 G] Push-endpoint challenge verification.
 *
 * Sealing the endpoint hides it from a database dump, but it does not prove the
 * subscriber can receive at that endpoint: any client could register an endpoint
 * it does not control. A one-time challenge sent through the push service and
 * echoed back over the authenticated transport proves control of the endpoint.
 *
 * The challenge is bound to `(deviceId, endpointSealed)`: the Redis key is the
 * hash of both, so the key itself carries neither the endpoint nor the raw
 * device id. The value is a 32-byte random challenge (hex), valid for 5 minutes.
 */

import { createHash, randomBytes } from 'node:crypto';
import { safeEqualStrings } from './validate.js';

export const PUSH_CHALLENGE_TTL_SECONDS = 5 * 60;

/** 32 random bytes; the hex form (64 characters) is what the client echoes. */
export const PUSH_CHALLENGE_BYTES = 32;

/** Minimal Redis client this module needs (easy to fake in tests). */
export interface PushChallengeStore {
  set(key: string, value: string, options: { EX: number }): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<unknown>;
}

export function pushChallengeKey(deviceId: string, endpointSealed: string): string {
  const tag = createHash('sha256').update(`${deviceId}\n${endpointSealed}`).digest('hex');
  return `push:challenge:${tag}`;
}

/**
 * Create and store a challenge for one subscription.
 *
 * @returns the challenge, or `null` when Redis fails — the subscription then
 *          stays unverified and expires after 24 hours instead of being trusted.
 */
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

/**
 * Check and burn a challenge. A match deletes the key, so the same value cannot
 * verify a second subscription or a replay. A mismatch or an expired key leaves
 * the row unverified; the next `push:subscribe` issues a fresh challenge.
 */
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
