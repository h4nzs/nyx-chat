// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 §44.23 N1] Per-pair new-chat quota.
 *
 * The daily quota only covers unverified accounts. These tests lock the pair
 * key: it is stable for one pair and day, separate for another pair or day, and
 * it never contains a raw account id (Redis is treated like a dump).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  NEW_CHAT_PAIR_DAILY_LIMIT,
  newChatDay,
  newChatPairKey,
  releaseDailyCounter,
  reserveDailyCounter,
} from '../src/utils/newChatQuota.js';
import { clearAtRestSecretCacheForTests } from '../src/utils/atRestSecrets.js';

const PEPPER = 'new-chat-quota-test-pepper';

async function withPepper<T>(fn: () => T | Promise<T>): Promise<T> {
  const prev = process.env.NYX_AT_REST_PEPPER;
  process.env.NYX_AT_REST_PEPPER = PEPPER;
  clearAtRestSecretCacheForTests();
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.NYX_AT_REST_PEPPER;
    else process.env.NYX_AT_REST_PEPPER = prev;
    clearAtRestSecretCacheForTests();
  }
}

test('the pair key is stable for one pair and day, and differs for another pair', async () => {
  await withPepper(async () => {
    const first = newChatPairKey('creator', 'target', '2026-12-13');
    assert.equal(first, newChatPairKey('creator', 'target', '2026-12-13'));
    assert.notEqual(first, newChatPairKey('creator', 'target', '2026-12-14'));
    assert.notEqual(first, newChatPairKey('creator', 'other', '2026-12-13'));
    assert.notEqual(first, newChatPairKey('other', 'target', '2026-12-13'));
  });
});

test('the pair key holds no raw account id', async () => {
  await withPepper(async () => {
    const key = newChatPairKey('creator-id-123', 'target-id-456', '2026-12-13');
    assert.doesNotMatch(key, /creator-id-123/);
    assert.doesNotMatch(key, /target-id-456/);
    assert.match(key, /^rl:newchat-pair:/);
  });
});

test('the limit is small and positive', () => {
  assert.ok(NEW_CHAT_PAIR_DAILY_LIMIT > 0 && NEW_CHAT_PAIR_DAILY_LIMIT <= 10);
});

test('the day string is the UTC calendar day', () => {
  assert.equal(newChatDay(new Date('2026-12-13T23:59:00Z')), '2026-12-13');
  assert.equal(newChatDay(new Date('2026-12-14T00:00:01Z')), '2026-12-14');
});

/** A Redis stand-in that owns the INCR/DECR arithmetic of one key. */
function fakeRedis() {
  const counts = new Map<string, number>();
  return {
    counts,
    eval: async (_script: string, options: { keys: string[] }) => {
      const key = options.keys[0]!;
      const next = (counts.get(key) ?? 0) + 1;
      counts.set(key, next);
      return next;
    },
    decr: async (key: string) => {
      const next = (counts.get(key) ?? 0) - 1;
      counts.set(key, next);
      return next;
    },
  };
}

test('a refused attempt gives its unit back, so only passers count', async () => {
  const redis = fakeRedis();
  const key = newChatPairKey('creator', 'target', '2026-12-13');

  for (let i = 1; i <= NEW_CHAT_PAIR_DAILY_LIMIT; i += 1) {
    assert.equal(await reserveDailyCounter(redis, key), i, 'sisa jatah terpakai berurutan');
  }

  // The attempt that is over the limit takes a unit, then the route gives it back.
  const over = await reserveDailyCounter(redis, key);
  assert.ok(over > NEW_CHAT_PAIR_DAILY_LIMIT);
  await releaseDailyCounter(redis, key);
  assert.equal(redis.counts.get(key), NEW_CHAT_PAIR_DAILY_LIMIT, 'penolakan tidak memakai jatah');

  // The next refused attempt sees the same count, so the limit does not drift.
  const again = await reserveDailyCounter(redis, key);
  assert.equal(again, NEW_CHAT_PAIR_DAILY_LIMIT + 1);
  await releaseDailyCounter(redis, key);
  assert.equal(redis.counts.get(key), NEW_CHAT_PAIR_DAILY_LIMIT);
});

test('a failed creation returns the unit it took', async () => {
  const redis = fakeRedis();
  const key = newChatPairKey('creator', 'target', '2026-12-13');

  assert.equal(await reserveDailyCounter(redis, key), 1);
  await releaseDailyCounter(redis, key);
  assert.equal(redis.counts.get(key), 0, 'pembuatan gagal tidak memakai jatah');
  assert.equal(await reserveDailyCounter(redis, key), 1, 'percobaan berikutnya mulai dari 1 lagi');
});

test('release never throws when Redis is down', async () => {
  const ok = await releaseDailyCounter({
    eval: async () => 1,
    decr: async () => { throw new Error('redis down'); },
  }, 'rl:newchat-pair:x');
  assert.equal(ok, false);
});
