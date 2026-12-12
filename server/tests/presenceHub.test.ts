// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PRESENCE_EVENT_PAD,
  PRESENCE_MAX_LEAVE_PUBLISHES,
  PRESENCE_ONLINE_TTL_MS,
  touchPresenceWith,
  type PresenceRedis,
} from '../src/realtime/presenceHub.js';

function fakeRedis(initial: Array<{ tag: string; score: number }> = []) {
  const members = new Map(initial.map((item) => [item.tag, item.score]));
  const revisions = new Map<string, number>();
  const published: Array<{ channel: string; event: Record<string, unknown> }> = [];
  const redis: PresenceRedis = {
    zAdd: async (_key, member) => {
      if (members.has(member.value)) {
        members.set(member.value, member.score);
        return 0;
      }
      members.set(member.value, member.score);
      return 1;
    },
    zRange: async () => [...members.keys()],
    zRangeByScore: async (_key, min, max) => {
      const low = min === '-inf' ? -Infinity : Number(min);
      const high = max === '+inf' ? Infinity : Number(max);
      return [...members.entries()]
        .filter(([, score]) => score >= low && score <= high)
        .map(([tag]) => tag);
    },
    zRem: async (_key, tag) => (members.delete(tag) ? 1 : 0),
    // Range removal mirrors Redis: one call drops the whole expired window.
    zRemRangeByScore: async (_key, min, max) => {
      const low = min === '-inf' ? -Infinity : Number(min);
      const high = max === '+inf' ? Infinity : Number(max);
      let removed = 0;
      for (const [tag, score] of members) {
        if (score >= low && score <= high) {
          members.delete(tag);
          removed += 1;
        }
      }
      return removed;
    },
    incr: async (key) => {
      const next = (revisions.get(key) ?? 0) + 1;
      revisions.set(key, next);
      return next;
    },
    get: async (key) => {
      const value = revisions.get(key);
      return value === undefined ? null : String(value);
    },
    publish: async (channel, message) => {
      published.push({ channel, event: JSON.parse(message) as Record<string, unknown> });
      return 1;
    },
  };
  return { redis, members, published };
}

test('presence lease: stale tag leaves, new tag joins, event carries only the opaque tag', async () => {
  const { redis, members, published } = fakeRedis([{ tag: 'stale-tag', score: 10 }]);
  const state = await touchPresenceWith(redis, 'c1', 'self-tag', 100);

  assert.deepEqual(state.online, ['self-tag']);
  assert.equal(state.rev, 1, 'one edge change advances the revision');
  assert.equal(members.has('stale-tag'), false);
  assert.equal(members.get('self-tag'), 100 + PRESENCE_ONLINE_TTL_MS);
  assert.deepEqual(published.map((entry) => entry.event), [
    { type: 'leave', tag: 'stale-tag', pad: PRESENCE_EVENT_PAD },
    { type: 'join', tag: 'self-tag', pad: PRESENCE_EVENT_PAD },
  ]);
  for (const entry of published) {
    assert.equal('userId' in entry.event, false);
    assert.equal('conversationId' in entry.event, false);
  }
  assert.ok(published.every((entry) => entry.channel === 'nyx:presence:c1'));
});

test('[audit] a mass expiry publishes at most PRESENCE_MAX_LEAVE_PUBLISHES leaves', async () => {
  const stale = Array.from({ length: 40 }, (_, i) => ({ tag: `stale-${i}`, score: 10 }));
  const { redis, members, published } = fakeRedis(stale);

  const state = await touchPresenceWith(redis, 'c1', 'self-tag', 100);

  // Every lease is still removed; only the fan-out is capped, because the
  // roster travels with the new revision anyway.
  assert.deepEqual(state.online, ['self-tag']);
  assert.equal(members.size, 1);
  const leaves = published.filter((entry) => entry.event.type === 'leave');
  assert.equal(leaves.length, PRESENCE_MAX_LEAVE_PUBLISHES);
});

test('presence lease: refreshing an online tag does not publish a duplicate join', async () => {
  const { redis, published } = fakeRedis();
  await touchPresenceWith(redis, 'c1', 'self-tag', 100);
  published.length = 0;
  const refreshed = await touchPresenceWith(redis, 'c1', 'self-tag', 110);
  assert.deepEqual(published, []);
  assert.equal(refreshed.rev, 1, 'a lease refresh does not advance the revision');
});
