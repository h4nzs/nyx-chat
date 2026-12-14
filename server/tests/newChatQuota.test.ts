// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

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

// Mirrors the two Lua scripts: check-then-INCR with TTL, and compare-then-DECR.
function fakeRedis() {
  const counts = new Map<string, number>();
  return {
    counts,
    expire: (key: string) => { counts.delete(key); },
    eval: async (script: string, options: { keys: string[]; arguments: string[] }) => {
      const key = options.keys[0]!;
      const current = counts.get(key) ?? 0;
      if (script.includes("'INCR'")) {
        if (current >= Number(options.arguments[0])) return -1;
        counts.set(key, current + 1);
        return current + 1;
      }
      if (current === Number(options.arguments[0])) {
        if (current === 1) counts.delete(key);
        else counts.set(key, current - 1);
      }
      return 1;
    },
  };
}

test('a refusal spends nothing, so only passers use the day', async () => {
  const redis = fakeRedis();
  const key = newChatPairKey('creator', 'target', '2026-12-13');

  for (let i = 1; i <= NEW_CHAT_PAIR_DAILY_LIMIT; i += 1) {
    assert.equal(await reserveDailyCounter(redis, key, NEW_CHAT_PAIR_DAILY_LIMIT), i, 'the daily units are used in order');
  }
  assert.equal(await reserveDailyCounter(redis, key, NEW_CHAT_PAIR_DAILY_LIMIT), -1);
  assert.equal(redis.counts.get(key), NEW_CHAT_PAIR_DAILY_LIMIT, 'a refusal leaves the counter alone');
});

test('a failed creation returns the unit it took', async () => {
  const redis = fakeRedis();
  const key = newChatPairKey('creator', 'target', '2026-12-13');

  const reserved = await reserveDailyCounter(redis, key, NEW_CHAT_PAIR_DAILY_LIMIT);
  assert.equal(reserved, 1);
  await releaseDailyCounter(redis, key, reserved);
  assert.equal(redis.counts.get(key), undefined, 'a failed create spends nothing');
  assert.equal(await reserveDailyCounter(redis, key, NEW_CHAT_PAIR_DAILY_LIMIT), 1, 'the next attempt starts at 1 again');
});

test('a release after the key expired writes nothing, so the next day starts at zero', async () => {
  const redis = fakeRedis();
  const key = newChatPairKey('creator', 'target', '2026-12-13');

  const reserved = await reserveDailyCounter(redis, key, NEW_CHAT_PAIR_DAILY_LIMIT);
  redis.expire(key); // the UTC day boundary passed and the TTL took the key

  await releaseDailyCounter(redis, key, reserved);
  assert.equal(redis.counts.get(key), undefined, 'the release must not write -1');
  assert.equal(await reserveDailyCounter(redis, key, NEW_CHAT_PAIR_DAILY_LIMIT), 1, 'the new day starts from zero');
});

test('a release keeps a unit another request reserved', async () => {
  const redis = fakeRedis();
  const key = newChatPairKey('creator', 'target', '2026-12-13');

  const first = await reserveDailyCounter(redis, key, NEW_CHAT_PAIR_DAILY_LIMIT);
  await reserveDailyCounter(redis, key, NEW_CHAT_PAIR_DAILY_LIMIT);

  await releaseDailyCounter(redis, key, first);
  assert.equal(redis.counts.get(key), 2, 'the counter moved on, so the unit stays');
});

test('release never throws when Redis is down', async () => {
  await releaseDailyCounter({
    eval: async () => { throw new Error('redis down'); },
  }, 'rl:newchat-pair:x', 1);
});
