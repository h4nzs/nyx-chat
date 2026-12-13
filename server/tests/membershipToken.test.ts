// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 §44.16] Self-enrollment of a member-minted conversation token.
 *
 * `enrollMembershipToken` writes only the hash of the token the caller minted,
 * keeps the epoch (a group client must stay aligned with the epoch inside its
 * metadata), renews the expiry, and refuses callers without a membership row so
 * the route can answer 404 instead of creating a phantom member.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { enrollMembershipToken, routingCandidates } from '../src/utils/routingIdentity.js';
import { clearAtRestSecretCacheForTests } from '../src/utils/atRestSecrets.js';
import { hashGroupToken } from '../src/utils/groupTokens.js';

const TOKEN = 'A'.repeat(43);

async function withPepper<T>(pepper: string, fn: () => T | Promise<T>): Promise<T> {
  const prev = process.env.NYX_AT_REST_PEPPER;
  process.env.NYX_AT_REST_PEPPER = pepper;
  clearAtRestSecretCacheForTests();
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.NYX_AT_REST_PEPPER;
    else process.env.NYX_AT_REST_PEPPER = prev;
    clearAtRestSecretCacheForTests();
  }
}

function makeDb(row: {
  id: string;
  tokenEpoch: number;
  tokenHash?: string;
  conversation: { groupState: { conversationId: string } | null } | null;
} | null) {
  const updates: Array<{ id: string; data: { tokenHash?: string; expiresAt?: Date; verifiedByTarget?: boolean } }> = [];
  const lookups: Array<{ conversationId: string; userId: { in: string[] } }> = [];
  const db = {
    userHiddenConversation: {
      async findFirst(args: { where: { conversationId: string; userId: { in: string[] } } }) {
        lookups.push({ conversationId: args.where.conversationId, userId: args.where.userId });
        return row;
      },
      async update(args: { where: { id: string }; data: { tokenHash?: string; expiresAt?: Date; verifiedByTarget?: boolean } }) {
        updates.push({ id: args.where.id, data: args.data });
        return {};
      },
    },
  };
  return { db, updates, lookups };
}

test('enrolls the hash of a member-minted token and keeps the epoch', async () => {
  await withPepper('p-membership-token', async () => {
    const { db, updates, lookups } = makeDb({
      id: 'membership-1',
      tokenEpoch: 4,
      conversation: { groupState: null },
    });

    const result = await enrollMembershipToken(db, {
      userId: 'u-a',
      conversationId: 'c1',
      token: TOKEN,
    });

    assert.deepEqual(result, { tokenEpoch: 4, isGroup: false, verified: true });
    assert.equal(updates.length, 1);
    assert.equal(updates[0]!.id, 'membership-1');
    assert.equal(updates[0]!.data.tokenHash, hashGroupToken(TOKEN));
    assert.ok(updates[0]!.data.expiresAt instanceof Date);
    assert.ok(updates[0]!.data.expiresAt.getTime() > Date.now());

    const expectedCandidates = await routingCandidates('u-a');
    assert.deepEqual(lookups, [{ conversationId: 'c1', userId: { in: expectedCandidates } }]);
  });
});

test('refuses to replace a creator-issued group token', async () => {
  await withPepper('p-membership-token', async () => {
    const { db, updates } = makeDb({
      id: 'membership-1',
      tokenEpoch: 4,
      tokenHash: hashGroupToken(TOKEN),
      conversation: { groupState: { conversationId: 'c1' } },
    });

    const result = await enrollMembershipToken(db, {
      userId: 'u-a',
      conversationId: 'group-1',
      token: 'B'.repeat(43),
    });

    assert.deepEqual(result, { tokenEpoch: 4, isGroup: true, verified: false });
    assert.equal(updates.length, 0, 'group token must stay creator-issued');
  });
});

test('proves a group member that enrolls the token it was given', async () => {
  await withPepper('p-membership-token', async () => {
    const { db, updates } = makeDb({
      id: 'membership-1',
      tokenEpoch: 4,
      tokenHash: hashGroupToken(TOKEN),
      conversation: { groupState: { conversationId: 'c1' } },
    });

    const result = await enrollMembershipToken(db, {
      userId: 'u-a',
      conversationId: 'group-1',
      token: TOKEN,
    });

    assert.deepEqual(result, { tokenEpoch: 4, isGroup: true, verified: true });
    assert.deepEqual(updates, [
      { id: 'membership-1', data: { verifiedByTarget: true } },
    ], 'only the proof flag changes; the token hash stays creator-issued');
  });
});

test('refuses a caller without a membership row', async () => {
  await withPepper('p-membership-token', async () => {
    const { db, updates } = makeDb(null);

    const result = await enrollMembershipToken(db, {
      userId: 'u-stranger',
      conversationId: 'c1',
      token: TOKEN,
    });

    assert.equal(result, null);
    assert.equal(updates.length, 0);
  });
});
