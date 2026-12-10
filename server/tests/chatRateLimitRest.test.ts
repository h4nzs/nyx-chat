// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [AUDIT message authz] Bucket jalur REST `POST /api/messages`.
 *
 * Rute ini dulu hanya dijaga limiter per-IP, sehingga satu akun bisa membanjiri
 * insert + fan-out lewat REST dengan laju yang tidak pernah diizinkan di jalur
 * realtime. Uji ini mengunci batas per akun (bukan per IP), pemisahan bucket
 * antar akun, tag HMAC di key Redis, dan fail-open saat Redis bermasalah.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RedisClientType } from 'redis';

import {
  consumeRestChatRateLimit,
  REST_CHAT_RATE_LIMIT,
  REST_RECEIPT_RATE_LIMIT,
} from '../src/utils/chatRateLimit.js';

/** Fake Redis: semantik INCR + EXPIRE dari skrip limiter. */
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

test('batas kontrak: 120 pesan/menit per akun', () => {
  assert.deepEqual({ ...REST_CHAT_RATE_LIMIT }, { limit: 120, windowSeconds: 60 });
});

test('pesan ke-120 lolos, ke-121 ditolak', async () => {
  const { redis } = fakeRedis();
  for (let i = 1; i <= 120; i += 1) {
    assert.equal(await consumeRestChatRateLimit(redis, 'user-a'), true, `pesan ke-${i} harus lolos`);
  }
  assert.equal(await consumeRestChatRateLimit(redis, 'user-a'), false, 'pesan ke-121 harus ditolak');
});

test('bucket terpisah per akun (bukan satu bucket bersama)', async () => {
  const { redis } = fakeRedis();
  for (let i = 0; i < 120; i += 1) await consumeRestChatRateLimit(redis, 'user-a');
  assert.equal(await consumeRestChatRateLimit(redis, 'user-a'), false);
  assert.equal(await consumeRestChatRateLimit(redis, 'user-b'), true, 'akun lain tidak ikut kehabisan kuota');
});

test('key Redis memakai tag HMAC, bukan userId mentah', async () => {
  const { redis, counters } = fakeRedis();
  await consumeRestChatRateLimit(redis, 'user-a');
  const [key] = [...counters.keys()];
  assert.match(key, /^rl:chat-rest:chat:[0-9a-f]{64}:\d+$/);
  assert.equal(key.includes('user-a'), false, 'dump Redis tidak boleh memuat userId');
});

test('[docs/44 A] kuota receipt terpisah dari kuota pesan', async () => {
  const { redis } = fakeRedis();
  const receipt = () => consumeRestChatRateLimit(
    redis,
    'user-a',
    REST_RECEIPT_RATE_LIMIT.limit,
    REST_RECEIPT_RATE_LIMIT.windowSeconds,
    'receipt',
  );

  for (let i = 1; i <= REST_RECEIPT_RATE_LIMIT.limit; i += 1) {
    assert.equal(await receipt(), true, `receipt ke-${i} harus lolos`);
  }
  assert.equal(await receipt(), false, 'receipt ke-121 harus ditolak');
  // Bukti pemisahan: 120 receipt tidak boleh menghabiskan 120 pesan.
  assert.equal(await consumeRestChatRateLimit(redis, 'user-a'), true, 'receipt tidak memakan kuota pesan');
});

test('Redis error → fail-open (ketersediaan lebih dulu)', async () => {
  const { redis, state } = fakeRedis();
  state.fail = true;
  assert.equal(await consumeRestChatRateLimit(redis, 'user-a'), true);
});
