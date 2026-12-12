// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * Behaviour of `jobs/messageSweeper.ts` without Postgres or Redis.
 *
 * The property under test is a retention promise, not "the function ran":
 * expired ciphertext is deleted even when the Redis fan-out fails, and the
 * notification still names the routing users of the affected conversation.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SWEEP_BATCH_SIZE,
  sweepExpiredBatch,
  type SweeperDb,
} from '../src/jobs/messageSweeper.js';

const NOW = new Date('2026-12-08T00:00:00Z');
const FOURTEEN_DAYS_AGO = new Date('2026-11-24T00:00:00Z');

interface FakeRow {
  id: string;
  conversationId: string;
}

function fakeDb (
  rows: FakeRow[],
  memberships: Array<{ userId: string | null; conversationId: string }>,
) {
  const deleted: string[] = [];
  const queries: unknown[] = [];
  const receiptQueries: unknown[] = [];
  const db: SweeperDb = {
    receiptBatch: {
      async deleteMany (args) {
        receiptQueries.push(args);
        return { count: 0 };
      },
    },
    message: {
      async findMany (args) {
        queries.push(args);
        return rows.slice(0, SWEEP_BATCH_SIZE);
      },
      async deleteMany (args) {
        const ids = (args as { where: { id: { in: string[] } } }).where.id.in;
        deleted.push(...ids);
        return { count: ids.length };
      },
      async findFirst () {
        return null;
      },
    },
    userHiddenConversation: {
      async findMany () {
        return memberships;
      },
    },
  };
  return { db, deleted, queries, receiptQueries };
}

test('sweeper deletes expired messages even when the Redis fan-out throws', async () => {
  const { db, deleted } = fakeDb(
    [{ id: 'm1', conversationId: 'c1' }, { id: 'm2', conversationId: 'c1' }],
    [{ userId: 'sealed-routing-id', conversationId: 'c1' }],
  );

  const removed = await sweepExpiredBatch({
    db,
    resolveUser: async () => 'user-1',
    notify: async () => {
      throw new Error('redis down');
    },
    log: () => {},
  }, NOW, FOURTEEN_DAYS_AGO);

  assert.equal(removed, 2);
  assert.deepEqual(deleted, ['m1', 'm2']);
});

test('sweeper notifies routing users and skips token-only membership rows', async () => {
  const { db } = fakeDb(
    [{ id: 'm1', conversationId: 'c1' }],
    [
      { userId: 'sealed-a', conversationId: 'c1' },
      { userId: null, conversationId: 'c1' },
    ],
  );

  const notified: Array<{ userIds: string[]; event: string; data: unknown }> = [];
  await sweepExpiredBatch({
    db,
    resolveUser: async (stored) => (stored === 'sealed-a' ? 'user-a' : null),
    notify: async (userIds, event, data) => {
      notified.push({ userIds, event, data });
    },
    log: () => {},
  }, NOW, FOURTEEN_DAYS_AGO);

  assert.deepEqual(notified, [{
    userIds: ['user-a'],
    event: 'message:deleted_batch',
    data: { messageIds: ['m1'], conversationId: 'c1' },
  }]);
});

test('sweeper deletes nothing and notifies nobody when no message is expired', async () => {
  const { db, deleted } = fakeDb([], []);

  const removed = await sweepExpiredBatch({
    db,
    resolveUser: async () => 'user-1',
    notify: async () => {
      assert.fail('notify must not run without expired messages');
    },
    log: () => {},
  }, NOW, FOURTEEN_DAYS_AGO);

  assert.equal(removed, 0);
  assert.deepEqual(deleted, []);
});

test('[docs/44 A] sweeper deletes expired receipt batches on the same run', async () => {
  const { db, receiptQueries } = fakeDb([], []);

  await sweepExpiredBatch({
    db,
    resolveUser: async () => null,
    notify: async () => {},
    log: () => {},
  }, NOW, FOURTEEN_DAYS_AGO);

  assert.deepEqual(receiptQueries, [{ where: { expiresAt: { lte: NOW } } }]);
});

test('[audit] one sealed routing id is opened once for the whole page', async () => {
  const { db } = fakeDb(
    [{ id: 'm1', conversationId: 'c1' }, { id: 'm2', conversationId: 'c2' }],
    [
      { userId: 'sealed-a', conversationId: 'c1' },
      { userId: 'sealed-a', conversationId: 'c2' },
      { userId: null, conversationId: 'c2' },
    ],
  );
  const opened: Array<string | null> = [];
  const notified: Array<{ userIds: string[]; conversationId: string }> = [];

  await sweepExpiredBatch({
    db,
    resolveUser: async (stored) => {
      opened.push(stored);
      return 'user-a';
    },
    notify: async (userIds, _event, data) => {
      notified.push({ userIds, conversationId: (data as { conversationId: string }).conversationId });
    },
    log: () => {},
  }, NOW, FOURTEEN_DAYS_AGO);

  assert.deepEqual(opened, ['sealed-a'], 'the same value is opened once, not once per row');
  assert.deepEqual(notified, [
    { userIds: ['user-a'], conversationId: 'c1' },
    { userIds: ['user-a'], conversationId: 'c2' },
  ]);
});

test('sweeper page asks only for expired rows, oldest first', async () => {
  const { db, queries } = fakeDb([], []);

  await sweepExpiredBatch({
    db,
    resolveUser: async () => null,
    notify: async () => {},
    log: () => {},
  }, NOW, FOURTEEN_DAYS_AGO);

  const args = queries[0] as {
    where: { OR: unknown[] };
    orderBy: { expiresAt: { sort: string } };
    take: number;
  };
  assert.deepEqual(args.where.OR, [
    { expiresAt: { not: null, lte: NOW } },
    { createdAt: { lte: FOURTEEN_DAYS_AGO } },
  ]);
  assert.equal(args.orderBy.expiresAt.sort, 'asc');
  assert.equal(args.take, SWEEP_BATCH_SIZE);
});
