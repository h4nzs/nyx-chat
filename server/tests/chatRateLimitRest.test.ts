// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [AUDIT message authz] Bucket for the REST `POST /api/messages` path.
 *
 * This route used to be guarded only by the per-IP limiter, so one account could
 * flood inserts + fan-out over REST at a rate the realtime path never allowed.
 * These tests pin the per-account bound (not per IP), bucket separation between
 * accounts, the HMAC tag in the Redis key, and the fail-open behaviour of the
 * availability-first callers.
 *
 * [Fix B3] They also pin the tri-state verdict: a dead Redis is reported as
 * `unavailable`, never as `allowed`, so the message route can fail closed for
 * accounts that are not verified. `consumeRestChatRateLimit` keeps the old
 * fail-open boolean for receipt/presence/history callers.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RedisClientType } from 'redis';

import {
  checkRestChatRateLimit,
  consumeRestChatRateLimit,
  REST_CHAT_RATE_LIMIT,
  REST_RECEIPT_RATE_LIMIT,
} from '../src/utils/chatRateLimit.js';

/** Fake Redis: the INCR + EXPIRE semantics of the limiter script. */
function fakeRedis() {
  const counters = new Map<string, number>();
  const state = { fail: false };
  const redis = {
    eval: async (_script: string, options: { keys: string[] }) => {
      if (state.fail) throw new Error('redis down');
      const key = options.keys[0];
      const next = (counters.get(key) ?? 0) + 1;
      counters.set(key, next);
      return next;
    },
  };
  return { redis: redis as unknown as RedisClientType, counters, state };
}

test('contract bound: 120 messages/minute per account', () => {
  assert.deepEqual({ ...REST_CHAT_RATE_LIMIT }, { limit: 120, windowSeconds: 60 });
});

test('message 120 passes, 121 is rejected', async () => {
  const { redis } = fakeRedis();
  for (let i = 1; i <= 120; i += 1) {
    assert.equal(await consumeRestChatRateLimit(redis, 'user-a'), true, `message ${i} must pass`);
  }
  assert.equal(await consumeRestChatRateLimit(redis, 'user-a'), false, 'message 121 must be rejected');
});

test('buckets are separate per account (not one shared bucket)', async () => {
  const { redis } = fakeRedis();
  for (let i = 0; i < 120; i += 1) await consumeRestChatRateLimit(redis, 'user-a');
  assert.equal(await consumeRestChatRateLimit(redis, 'user-a'), false);
  assert.equal(await consumeRestChatRateLimit(redis, 'user-b'), true, 'another account keeps its quota');
});

test('the Redis key uses the HMAC tag, not a raw userId', async () => {
  const { redis, counters } = fakeRedis();
  await consumeRestChatRateLimit(redis, 'user-a');
  const [key] = [...counters.keys()];
  assert.match(key, /^rl:chat-rest:chat:[0-9a-f]{64}:\d+$/);
  assert.equal(key.includes('user-a'), false, 'a Redis dump must not contain a userId');
});

test('[docs/44 A] receipt quota is separate from the message quota', async () => {
  const { redis } = fakeRedis();
  const receipt = () => consumeRestChatRateLimit(
    redis,
    'user-a',
    REST_RECEIPT_RATE_LIMIT.limit,
    REST_RECEIPT_RATE_LIMIT.windowSeconds,
    'receipt',
  );

  for (let i = 1; i <= REST_RECEIPT_RATE_LIMIT.limit; i += 1) {
    assert.equal(await receipt(), true, `receipt ${i} must pass`);
  }
  assert.equal(await receipt(), false, 'receipt 121 must be rejected');
  // Proof of separation: 120 receipts must not drain the 120-message budget.
  assert.equal(await consumeRestChatRateLimit(redis, 'user-a'), true, 'receipts do not spend the message quota');
});

test('Redis error → fail-open for availability-first callers', async () => {
  const { redis, state } = fakeRedis();
  state.fail = true;
  assert.equal(await consumeRestChatRateLimit(redis, 'user-a'), true);
});

test('[Fix B3] the tri-state verdict reports allowed, limited and unavailable', async () => {
  const { redis, state } = fakeRedis();
  assert.equal(await checkRestChatRateLimit(redis, 'user-a'), 'allowed');

  for (let i = 2; i <= 120; i += 1) await checkRestChatRateLimit(redis, 'user-a');
  assert.equal(await checkRestChatRateLimit(redis, 'user-a'), 'limited');

  state.fail = true;
  assert.equal(await checkRestChatRateLimit(redis, 'user-a'), 'unavailable');
});

test('[Fix B3] a dead Redis is never reported as allowed (the send route fails closed)', async () => {
  const { redis, state } = fakeRedis();
  state.fail = true;
  assert.equal(await checkRestChatRateLimit(redis, 'user-a'), 'unavailable');
  // The availability-first wrapper still answers true, which is why only the
  // message route may use the verdict.
  assert.equal(await consumeRestChatRateLimit(redis, 'user-a'), true);
});
