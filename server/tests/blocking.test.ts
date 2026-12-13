// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  blockedPairExists,
  resolveMembershipAccount,
  type BlockedUserDb,
  type MembershipAccountLookup,
} from '../src/utils/blocking.js';
import {
  blockedUserTag,
  routingIdentity,
} from '../src/utils/routingIdentity.js';
import {
  clearAtRestSecretCacheForTests,
  sealAtRest,
} from '../src/utils/atRestSecrets.js';

const PEPPER = 'blocking-test-pepper';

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

function matches(row: BlockRow, where: Record<string, unknown>): boolean {
  const or = where.OR;
  if (!Array.isArray(or)) return false;
  return or.some((clause) => Object.entries(clause as Record<string, unknown>).every(([field, condition]) => {
    const value = row[field as keyof BlockRow];
    const list = (condition as { in?: unknown[] }).in;
    return Array.isArray(list) ? list.includes(value) : value === condition;
  }));
}

function makeBlockDb(rows: BlockRow[]): BlockedUserDb & { calls: number } {
  const db = {
    calls: 0,
    blockedUser: {
      findMany: async (args: { where: Record<string, unknown>; take?: number }) => {
        db.calls += 1;
        const matched = rows.filter((row) => matches(row, args.where));
        return args.take ? matched.slice(0, args.take) : matched;
      },
    },
  };
  return db;
}

async function blockRow(blocker: string, blocked: string): Promise<BlockRow> {
  return { blockerTag: await blockedUserTag(blocker), blockedTag: await blockedUserTag(blocked) };
}

test('blockedPairExists is true in either direction, false without a pair', async () => {
  await withPepper(async () => {
    const reverse = makeBlockDb([await blockRow('peer', 'creator')]);
    assert.equal(await blockedPairExists(reverse, 'creator', ['peer']), true);

    const forward = makeBlockDb([await blockRow('creator', 'peer')]);
    assert.equal(await blockedPairExists(forward, 'creator', ['peer']), true);

    const unrelated = makeBlockDb([await blockRow('peer', 'someone-else')]);
    assert.equal(await blockedPairExists(unrelated, 'creator', ['peer']), false);
  });
});

test('blockedPairExists ignores self and empty input without querying', async () => {
  await withPepper(async () => {
    const db = makeBlockDb([await blockRow('creator', 'creator')]);
    assert.equal(await blockedPairExists(db, 'creator', ['creator', '']), false);
    assert.equal(db.calls, 0);
  });
});

test('resolveMembershipAccount opens the sealed routing identity', async () => {
  await withPepper(async () => {
    const db: MembershipAccountLookup = {
      userHiddenConversation: {
        findUnique: async () => ({ userId: await routingIdentity('account-1') }),
      },
    };
    assert.equal(await resolveMembershipAccount(db, 'membership-1'), 'account-1');
  });
});

test('resolveMembershipAccount returns null for a missing row, a null identity or a broken value', async () => {
  await withPepper(async () => {
    const missing: MembershipAccountLookup = {
      userHiddenConversation: { findUnique: async () => null },
    };
    assert.equal(await resolveMembershipAccount(missing, 'membership-1'), null);

    const legacy: MembershipAccountLookup = {
      userHiddenConversation: { findUnique: async () => ({ userId: null }) },
    };
    assert.equal(await resolveMembershipAccount(legacy, 'membership-1'), null);

    const broken: MembershipAccountLookup = {
      userHiddenConversation: { findUnique: async () => ({ userId: 'not-a-sealed-value' }) },
    };
    assert.equal(await resolveMembershipAccount(broken, 'membership-1'), null);
  });
});

test('a membership identity sealed with one pepper does not open with another', async () => {
  const sealed = await withPepper(async () => sealAtRest('account-1'));
  await withPepper(async () => {
    const db: MembershipAccountLookup = {
      userHiddenConversation: { findUnique: async () => ({ userId: sealed }) },
    };
    assert.equal(await resolveMembershipAccount(db, 'membership-1'), 'account-1');
  });
});
