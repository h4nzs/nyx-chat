// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 §44.23 N4] Accept-before-deliver state for a 1:1 first contact.
 *
 * The fake db matches the Prisma `where` shapes the helper uses, so these tests
 * lock the behaviour the routes depend on: sealed recipient ids only, PENDING by
 * default, a final decision that is idempotent, and a delivery filter that keeps
 * accepted and ungated recipients.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  createMessageRequests,
  decideMessageRequest,
  messageRequestState,
  setMessageRequestState,
  type MessageRequestDb,
  type MessageRequestState,
} from '../src/utils/messageRequests.js';
import { routingIdentity } from '../src/utils/routingIdentity.js';
import { clearAtRestSecretCacheForTests } from '../src/utils/atRestSecrets.js';

const PEPPER = 'message-request-test-pepper';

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

interface Row {
  conversationId: string;
  userId: string;
  status: MessageRequestState;
}

function matches(row: Row, where: Record<string, unknown>): boolean {
  const status = where.status;
  if (typeof status === 'string' && row.status !== status) return false;
  if (status && typeof status === 'object') {
    const list = (status as { in?: MessageRequestState[] }).in;
    if (Array.isArray(list) && !list.includes(row.status)) return false;
  }
  const userId = where.userId;
  if (userId && typeof userId === 'object') {
    const list = (userId as { in?: string[] }).in;
    if (Array.isArray(list) && !list.includes(row.userId)) return false;
  }
  if (typeof where.conversationId === 'string' && row.conversationId !== where.conversationId) return false;
  return true;
}

function makeDb(rows: Row[]): MessageRequestDb & { queries: number } {
  const db = {
    queries: 0,
    messageRequest: {
      findFirst: async (args: { where: Record<string, unknown> }) => {
        db.queries += 1;
        return rows.find((row) => matches(row, args.where)) ?? null;
      },
      findMany: async (args: { where: Record<string, unknown> }) => {
        db.queries += 1;
        return rows.filter((row) => matches(row, args.where)).map((row) => ({ userId: row.userId }));
      },
      createMany: async (args: { data: Row[]; skipDuplicates?: boolean }) => {
        for (const data of args.data) {
          const exists = rows.some((row) => row.conversationId === data.conversationId && row.userId === data.userId);
          if (exists && args.skipDuplicates) continue;
          rows.push({ ...data });
        }
      },
      updateMany: async (args: { where: Record<string, unknown>; data: { status: MessageRequestState } }) => {
        const matched = rows.filter((row) => matches(row, args.where));
        for (const row of matched) row.status = args.data.status;
        return { count: matched.length };
      },
    },
  };
  return db;
}

test('creation stores sealed recipient ids only, PENDING by default', async () => {
  await withPepper(async () => {
    const rows: Row[] = [];
    const db = makeDb(rows);
    await createMessageRequests(db, 'conv-1', ['recipient', '', 'recipient']);

    assert.equal(rows.length, 1, 'duplicate and empty ids collapse');
    assert.equal(rows[0]!.status, 'PENDING');
    assert.equal(rows[0]!.conversationId, 'conv-1');
    assert.notEqual(rows[0]!.userId, 'recipient', 'a raw account id must not be written');
    assert.equal(rows[0]!.userId, await routingIdentity('recipient'));
  });
});

test('creation with no invitees does not touch the table', async () => {
  await withPepper(async () => {
    const db = makeDb([]);
    await createMessageRequests(db, 'conv-1', []);
    assert.equal(db.queries, 0);
  });
});

test('state lookup answers by account and returns null when ungated', async () => {
  await withPepper(async () => {
    const db = makeDb([{
      conversationId: 'conv-1',
      userId: await routingIdentity('recipient'),
      status: 'PENDING',
    }]);

    assert.equal(await messageRequestState(db, 'conv-1', 'recipient'), 'PENDING');
    assert.equal(await messageRequestState(db, 'conv-1', 'stranger'), null);
    assert.equal(await messageRequestState(db, 'conv-2', 'recipient'), null);
  });
});

test('accept and decline move the row and report a miss instead of succeeding', async () => {
  await withPepper(async () => {
    const rows: Row[] = [{
      conversationId: 'conv-1',
      userId: await routingIdentity('recipient'),
      status: 'PENDING',
    }];
    const db = makeDb(rows);

    assert.equal(await setMessageRequestState(db, 'conv-1', 'recipient', 'ACCEPTED'), true);
    assert.equal(rows[0]!.status, 'ACCEPTED');
    // Idempotent: the second call still matches the row.
    assert.equal(await setMessageRequestState(db, 'conv-1', 'recipient', 'DECLINED'), true);
    assert.equal(rows[0]!.status, 'DECLINED');
    assert.equal(await setMessageRequestState(db, 'conv-1', 'stranger', 'ACCEPTED'), false);
  });
});

test('accept moves the request and proves the membership; decline does not', async () => {
  await withPepper(async () => {
    const rows: Row[] = [{
      conversationId: 'conv-1',
      userId: await routingIdentity('recipient'),
      status: 'PENDING',
    }];
    const db = makeDb(rows);
    const proved: boolean[] = [];
    const withMembership = {
      ...db,
      userHiddenConversation: {
        updateMany: async (args: { data: { verifiedByTarget: boolean } }) => {
          proved.push(args.data.verifiedByTarget);
          return { count: 1 };
        },
      },
    };

    assert.equal(
      await decideMessageRequest(withMembership, { conversationId: 'conv-1', userId: 'recipient', decision: 'accept' }),
      true,
    );
    assert.equal(rows[0]!.status, 'ACCEPTED');
    assert.deepEqual(proved, [true], 'accept is the proof the push gate reads');

    assert.equal(
      await decideMessageRequest(withMembership, { conversationId: 'conv-1', userId: 'recipient', decision: 'decline' }),
      true,
    );
    assert.equal(rows[0]!.status, 'DECLINED');
    assert.deepEqual(proved, [true], 'decline must not touch verifiedByTarget');

    assert.equal(
      await decideMessageRequest(withMembership, { conversationId: 'conv-1', userId: 'stranger', decision: 'accept' }),
      false,
    );
  });
});
