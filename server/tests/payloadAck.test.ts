// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 M] Ack-cursor deletion policy, without Postgres or Redis.
 *
 * The property under test is the fail-closed floor: content is erased only when
 * every member has acknowledged a sequence number at or above it. A joiner, an
 * evicted ack, or a Redis failure must erase nothing.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PAYLOAD_ACK_MAX_BATCH,
  PAYLOAD_ACK_MAX_BATCHES,
  ackPayloads,
  computeAckFloor,
  payloadAckKey,
  prismaPayloadAckDb,
  type PayloadAckDb,
  type PayloadAckRedisClient,
} from '../src/utils/payloadAck.js';
import { isConversationTokenHttpRequest } from '../src/utils/conversationAuth.js';
import { MEMBERSHIP_ROW_GRACE_MS } from '../src/utils/groupTokens.js';

function fakeRedis (acks: Record<string, string> = {}, fail = false) {
  const calls: Array<{ keys: string[]; arguments: string[] }> = [];
  const redis: PayloadAckRedisClient = {
    async eval (_script, options) {
      calls.push(options);
      if (fail) throw new Error('redis down');
      return 1;
    },
    async hGetAll () {
      if (fail) throw new Error('redis down');
      return acks;
    },
  };
  return { redis, calls };
}

function fakeDb (options: {
  messageSeq?: number | null;
  readers?: string[];
  removed?: number;
  onDelete?: () => void;
} = {}) {
  const deletedFloors: number[] = [];
  const db: PayloadAckDb = {
    async conversationSeq () {
      return options.messageSeq === undefined ? 10 : options.messageSeq;
    },
    async listReaderTags () {
      return options.readers ?? ['tag-a', 'tag-b'];
    },
    async deletePayloadsBelow (_conversationId, floor) {
      deletedFloors.push(floor);
      options.onDelete?.();
      return options.removed ?? 1;
    },
  };
  return { db, deletedFloors };
}

test('floor requires every member: a missing ack deletes nothing', () => {
  assert.equal(computeAckFloor(['a', 'b'], { a: 7 }, 10), null);
  assert.equal(computeAckFloor(['a', 'b'], { a: 7, b: 9 }, 10), 7);
  assert.equal(computeAckFloor([], {}, 10), null);
});

test('floor ignores a stale ack and clamps to the conversation seq', () => {
  assert.equal(computeAckFloor(['a', 'b'], { a: 2, b: 9 }, 10), 2, 'the lower ack wins');
  assert.equal(computeAckFloor(['a'], { a: 40 }, 10), 10, 'never above messageSeq');
  assert.equal(computeAckFloor(['a'], { a: 0 }, 10), null, 'zero means nothing to erase');
});

test('ack stores the clamped value and erases up to the floor', async () => {
  const { redis, calls } = fakeRedis();
  const { db, deletedFloors } = fakeDb({ readers: ['tag-a'], messageSeq: 5 });

  const result = await ackPayloads(redis, db, { conversationId: 'c1', readerTag: 'tag-a', ackedSeq: 9 });

  assert.deepEqual(result, { clamped: 5, floor: 5, deleted: 1 });
  assert.deepEqual(deletedFloors, [5]);
  assert.deepEqual(calls[0]!.keys, [payloadAckKey('c1')]);
  assert.equal(calls[0]!.arguments[0], 'tag-a');
  assert.equal(calls[0]!.arguments[1], '5');
});

test('a member who never acked blocks the floor', async () => {
  const { redis } = fakeRedis({ 'tag-a': '8' });
  const { db, deletedFloors } = fakeDb({ readers: ['tag-a', 'tag-b'] });

  const result = await ackPayloads(redis, db, { conversationId: 'c1', readerTag: 'tag-a', ackedSeq: 8 });

  assert.equal(result.floor, null);
  assert.equal(result.deleted, 0);
  assert.deepEqual(deletedFloors, [], 'no delete without every ack');
});

test('a stale ack never lowers a newer one', async () => {
  const { redis } = fakeRedis({ 'tag-a': '9' });
  const { db, deletedFloors } = fakeDb({ readers: ['tag-a'] });

  const result = await ackPayloads(redis, db, { conversationId: 'c1', readerTag: 'tag-a', ackedSeq: 3 });

  assert.equal(result.floor, 9, 'the stored higher ack wins');
  assert.deepEqual(deletedFloors, [9]);
});

test('a Redis failure erases nothing', async () => {
  const { redis } = fakeRedis({}, true);
  const { db, deletedFloors } = fakeDb();

  const result = await ackPayloads(redis, db, { conversationId: 'c1', readerTag: 'tag-a', ackedSeq: 8 });

  assert.equal(result.floor, null);
  assert.equal(result.deleted, 0);
  assert.deepEqual(deletedFloors, []);
});

test('a huge backlog is deleted in bounded batches', async () => {
  const { redis } = fakeRedis();
  const { db, deletedFloors } = fakeDb({ readers: ['tag-a'], removed: PAYLOAD_ACK_MAX_BATCH });

  const result = await ackPayloads(redis, db, { conversationId: 'c1', readerTag: 'tag-a', ackedSeq: 10 });

  assert.equal(deletedFloors.length, PAYLOAD_ACK_MAX_BATCHES);
  assert.equal(result.deleted, PAYLOAD_ACK_MAX_BATCH * PAYLOAD_ACK_MAX_BATCHES);
});

test('the advisory lock no-op path reports no deletion', async () => {
  const { redis } = fakeRedis();
  const { db } = fakeDb({ readers: ['tag-a'], removed: 0 });

  const result = await ackPayloads(redis, db, { conversationId: 'c1', readerTag: 'tag-a', ackedSeq: 10 });

  assert.equal(result.floor, 10);
  assert.equal(result.deleted, 0);
});

test('the reader set counts membership rows inside the grace window, not older ones', async () => {
  // Deleting a payload before its reader could fetch it is worse than keeping
  // it: an expired member re-enrolls and must still find the history. Inside
  // `MEMBERSHIP_ROW_GRACE_MS` the row still counts; past it the row only blocks
  // the floor, and `jobs/cleanup.ts` deletes exactly those rows.
  const queried: Array<Record<string, unknown>> = [];
  const db = prismaPayloadAckDb({
    conversation: { findUnique: async () => ({ messageSeq: 3 }) },
    userHiddenConversation: {
      findMany: async (args: { where: Record<string, unknown> }) => {
        queried.push(args.where);
        return [{ readerTag: 'expired-tag' }];
      },
    },
    $transaction: async () => 0,
  });

  assert.deepEqual(await db.listReaderTags('c1'), ['expired-tag']);
  const where = queried[0] as Record<string, unknown>;
  assert.equal(where.conversationId, 'c1');
  const expiresAt = where.expiresAt as { gt?: Date } | undefined;
  assert.ok(expiresAt?.gt instanceof Date, 'the query filters on the grace window');
  const age = Date.now() - (expiresAt.gt as Date).getTime();
  assert.ok(
    Math.abs(age - MEMBERSHIP_ROW_GRACE_MS) < 60_000,
    'rows expired longer ago than the grace window do not hold the floor',
  );
});

test('an expired member still holds the floor until it acks', async () => {
  const { redis } = fakeRedis({ 'tag-a': '5' });
  const db = prismaPayloadAckDb({
    conversation: { findUnique: async () => ({ messageSeq: 5 }) },
    userHiddenConversation: {
      findMany: async () => [{ readerTag: 'tag-a' }, { readerTag: 'expired-tag' }],
    },
    $transaction: async () => 0,
  });

  const result = await ackPayloads(redis, db, { conversationId: 'c1', readerTag: 'tag-a', ackedSeq: 5 });

  assert.equal(result.floor, null);
  assert.equal(result.deleted, 0);
});

test('ack is a CSRF-exempt token route, and nothing else is', () => {
  const headers = { 'x-nyx-conversation-token': 'token' };
  assert.equal(
    isConversationTokenHttpRequest({ headers, method: 'POST', path: '/api/messages/c1/ack' }),
    true,
  );
  assert.equal(
    isConversationTokenHttpRequest({ headers, method: 'POST', path: '/api/messages/c1/ack/extra' }),
    false,
  );
  assert.equal(
    isConversationTokenHttpRequest({ headers, method: 'GET', path: '/api/messages/c1/ack' }),
    false,
  );
});
