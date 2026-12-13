// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 §44.23] One delivery filter for block and message-request state.
 *
 * The old code ran two filters that each sealed every target id. These tests
 * lock the merged contract: both directions of a block drop the target, a
 * PENDING/DECLINED request drops it only for a 1:1, a group skips that query,
 * and the database never receives a raw account id.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  filterDeliveryRecipients,
  type DeliveryFilterDb,
} from '../src/utils/deliveryRecipients.js';
import { blockedUserTag, routingIdentity } from '../src/utils/routingIdentity.js';
import { clearAtRestSecretCacheForTests } from '../src/utils/atRestSecrets.js';

const PEPPER = 'delivery-filter-test-pepper';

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

type BlockRow = { blockerTag: string; blockedTag: string };
type RequestRow = { userId: string; status: 'PENDING' | 'DECLINED' | 'ACCEPTED' };

interface Calls {
  blocks: number;
  requests: number;
  blockValues: unknown[];
  requestValues: unknown[];
}

function makeDb(blocks: BlockRow[], requests: RequestRow[]): DeliveryFilterDb & { calls: Calls } {
  const calls: Calls = { blocks: 0, requests: 0, blockValues: [], requestValues: [] };
  return {
    calls,
    blockedUser: {
      findMany: async (args: { where: { OR: Array<Record<string, { in?: unknown[] }>> } }) => {
        calls.blocks += 1;
        for (const clause of args.where.OR) {
          for (const condition of Object.values(clause)) {
            calls.blockValues.push(...(condition.in ?? []));
          }
        }
        return blocks;
      },
    },
    messageRequest: {
      findMany: async (args: { where: { status: { in: string[] }; userId: { in: string[] } } }) => {
        calls.requests += 1;
        calls.requestValues.push(...args.where.userId.in);
        return requests
          .filter((row) => args.where.status.in.includes(row.status))
          .filter((row) => args.where.userId.in.includes(row.userId))
          .map((row) => ({ userId: row.userId }));
      },
    },
  };
}

async function blockRow(blocker: string, blocked: string): Promise<BlockRow> {
  return { blockerTag: await blockedUserTag(blocker), blockedTag: await blockedUserTag(blocked) };
}

test('no rows: every target survives, one query each', async () => {
  await withPepper(async () => {
    const db = makeDb([], []);
    assert.deepEqual(
      await filterDeliveryRecipients(db, {
        conversationId: 'conv-1',
        senderUserId: 'sender',
        targetUserIds: ['a', 'b'],
        checkPendingRequests: true,
      }),
      ['a', 'b'],
    );
    assert.equal(db.calls.blocks, 1);
    assert.equal(db.calls.requests, 1);
  });
});

test('a block drops the target in both directions', async () => {
  await withPepper(async () => {
    const db = makeDb(
      [await blockRow('target', 'sender'), await blockRow('sender', 'other')],
      [],
    );
    assert.deepEqual(
      await filterDeliveryRecipients(db, {
        conversationId: 'conv-1',
        senderUserId: 'sender',
        targetUserIds: ['target', 'other', 'safe'],
        checkPendingRequests: false,
      }),
      ['safe'],
    );
  });
});

test('a PENDING or DECLINED request drops the recipient on a 1:1', async () => {
  await withPepper(async () => {
    const db = makeDb([], [
      { userId: await routingIdentity('pending'), status: 'PENDING' },
      { userId: await routingIdentity('declined'), status: 'DECLINED' },
      { userId: await routingIdentity('accepted'), status: 'ACCEPTED' },
    ]);
    assert.deepEqual(
      await filterDeliveryRecipients(db, {
        conversationId: 'conv-1',
        senderUserId: 'sender',
        targetUserIds: ['pending', 'declined', 'accepted', 'no-row'],
        checkPendingRequests: true,
      }),
      ['accepted', 'no-row'],
    );
  });
});

test('a group skips the request query entirely', async () => {
  await withPepper(async () => {
    const db = makeDb([], [{ userId: await routingIdentity('pending'), status: 'PENDING' }]);
    assert.deepEqual(
      await filterDeliveryRecipients(db, {
        conversationId: 'group-1',
        senderUserId: 'sender',
        targetUserIds: ['pending'],
        checkPendingRequests: false,
      }),
      ['pending'],
    );
    assert.equal(db.calls.requests, 0, 'no request lookup for a group');
  });
});

test('self, empty and duplicate targets are normalised before the query', async () => {
  await withPepper(async () => {
    const db = makeDb([], []);
    assert.deepEqual(
      await filterDeliveryRecipients(db, {
        conversationId: 'conv-1',
        senderUserId: 'sender',
        targetUserIds: ['sender', '', 'a', 'a'],
        checkPendingRequests: true,
      }),
      ['a'],
    );
    assert.deepEqual(
      await filterDeliveryRecipients(db, {
        conversationId: 'conv-1',
        senderUserId: 'sender',
        targetUserIds: [],
        checkPendingRequests: true,
      }),
      [],
    );
    assert.equal(db.calls.blocks, 1, 'empty input queries nothing');
  });
});

test('the database receives sealed tags, never a raw account id', async () => {
  await withPepper(async () => {
    const db = makeDb([], []);
    await filterDeliveryRecipients(db, {
      conversationId: 'conv-1',
      senderUserId: 'sender',
      targetUserIds: ['target'],
      checkPendingRequests: true,
    });
    assert.ok(db.calls.blockValues.length > 0);
    for (const value of [...db.calls.blockValues, ...db.calls.requestValues]) {
      assert.notEqual(value, 'sender');
      assert.notEqual(value, 'target');
    }
  });
});
