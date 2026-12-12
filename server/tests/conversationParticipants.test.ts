// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [AUDIT PASS 2 — REG-2/N-02] Per-conversation participant proof.
 *
 * What is locked here is the production DATA shape, not a fake that "should"
 * exist: a 1:1 conversation has no `UserHiddenConversation` row (the client
 * sends no `targetDeliveryTokens` for 1:1), so proof must
 * come from a receipt batch (`ReceiptBatch.readerTag`, docs/44 A) or a device
 * session key. Without either, typing and 1:1 session-key recovery die.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  filterConversationParticipants,
  isConversationParticipant,
  type ConversationParticipantDb,
} from '../src/utils/conversationParticipants.js';
import {
  clearAtRestSecretCacheForTests,
  conversationScopedTag,
  sealAtRest,
} from '../src/utils/atRestSecrets.js';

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

interface FakeOptions {
  conversationId?: string;
  /** Rows the target proved by using its own token. */
  members?: string[];
  /** Invite-created rows that the target never used. */
  unverifiedMembers?: string[];
  /** Users with a receipt in this conversation (opaque tag). */
  receipts?: string[];
  /** Users with a device session key in this conversation. */
  sessionKeys?: string[];
}

async function makeDb (opts: FakeOptions = {}) {
  const conversationId = opts.conversationId ?? 'c1';
  const sealed = new Map<string, string>();
  for (const member of opts.members ?? []) sealed.set(await sealAtRest(member), member);
  const unverified = new Set(opts.unverifiedMembers ?? []);
  for (const member of opts.unverifiedMembers ?? []) sealed.set(await sealAtRest(member), member);
  const receiptTags = new Map<string, string>();
  for (const userId of opts.receipts ?? []) {
    receiptTags.set(conversationScopedTag(conversationId, userId), userId);
  }
  const sessionUsers = new Set(opts.sessionKeys ?? []);
  const calls = { membership: 0, receipt: 0, sessionKey: 0 };

  const db: ConversationParticipantDb = {
    userHiddenConversation: {
      async findMany (args) {
        calls.membership += 1;
        const where = args.where as {
          conversationId?: string;
          userId?: { in?: string[] };
          verifiedByTarget?: boolean;
        };
        if (where.conversationId !== conversationId) return [];
        const candidates = where.userId?.in ?? [];
        return candidates
          .filter((candidate) => sealed.has(candidate))
          .filter((candidate) => !(where.verifiedByTarget === true && unverified.has(sealed.get(candidate)!)))
          .map((userId) => ({ userId }));
      },
    },
    receiptBatch: {
      async findMany (args) {
        calls.receipt += 1;
        const where = args.where as { readerTag?: { in?: string[] }; conversationId?: string };
        // [docs/44 A] A receipt batch is scoped to its conversation.
        if (where.conversationId !== conversationId) return [];
        return (where.readerTag?.in ?? [])
          .filter((tag) => receiptTags.has(tag))
          .map((readerTag) => ({ readerTag }));
      },
    },
    sessionKey: {
      async findMany (args) {
        calls.sessionKey += 1;
        const where = args.where as { conversationId?: string; device?: { userId?: { in?: string[] } } };
        if (where.conversationId !== conversationId) return [];
        return (where.device?.userId?.in ?? [])
          .filter((userId) => sessionUsers.has(userId))
          .map((userId) => ({ device: { userId } }));
      },
    },
  };

  return { db, calls };
}

test('proof 1: membership row (sealed userId) → participant', async () => {
  await withPepper('p-participants', async () => {
    const { db, calls } = await makeDb({ members: ['u-a'] });
    assert.equal(await isConversationParticipant(db, 'c1', 'u-a'), true);
    assert.equal(calls.receipt, 0, 'no receipt query needed when membership is enough');
  });
});

test('an invite-created row is not proof until its target uses the token', async () => {
  await withPepper('p-participants-invite', async () => {
    const { db } = await makeDb({ unverifiedMembers: ['u-invited'] });
    assert.equal(await isConversationParticipant(db, 'c1', 'u-invited'), false);

    // The target used the token (or sent a receipt/key) → proven.
    const active = await makeDb({ members: ['u-invited'] });
    assert.equal(await isConversationParticipant(active.db, 'c1', 'u-invited'), true);
  });
});

test('proof 2: opaque-tagged receipt in that conversation → participant (1:1 case)', async () => {
  await withPepper('p-participants', async () => {
    const { db, calls } = await makeDb({ receipts: ['u-b'] });
    assert.equal(await isConversationParticipant(db, 'c1', 'u-b'), true);
    assert.equal(calls.membership, 1, 'membership is still tried first (one query)');
  });
});

test('proof 3: device session key in that conversation → participant', async () => {
  await withPepper('p-participants', async () => {
    const { db } = await makeDb({ sessionKeys: ['u-c'] });
    assert.equal(await isConversationParticipant(db, 'c1', 'u-c'), true);
  });
});

test('no proof → not a participant (fail-closed)', async () => {
  await withPepper('p-participants', async () => {
    const { db } = await makeDb({ members: ['u-a'], receipts: ['u-b'], sessionKeys: ['u-c'] });
    assert.equal(await isConversationParticipant(db, 'c1', 'u-stranger'), false);
    assert.equal(await isConversationParticipant(db, 'c1', ''), false);
    assert.equal(await isConversationParticipant(db, 'c1', 'x'.repeat(65)), false);
    assert.equal(await isConversationParticipant(db, 'c1', 42), false);
  });
});

test('proof is scoped to conversationId — members of another group do not pass', async () => {
  await withPepper('p-participants', async () => {
    const { db } = await makeDb({ members: ['u-a'], receipts: ['u-a'], sessionKeys: ['u-a'] });
    assert.equal(
      await isConversationParticipant(db, 'c-other', 'u-a'),
      false,
      'membership/receipt/session key in c1 must not be used for another conversation (N-02)'
    );
  });
});

test('filterConversationParticipants: membership + receipt combined, deduped, invalid values dropped', async () => {
  await withPepper('p-participants', async () => {
    const { db } = await makeDb({ members: ['u-a'], receipts: ['u-b'] });
    const allowed = await filterConversationParticipants(
      db,
      'c1',
      ['u-a', 'u-b', 'u-b', 'u-stranger', null, 123, '', 'y'.repeat(65)]
    );
    assert.deepEqual(allowed, ['u-a', 'u-b']);
  });
});

test('filterConversationParticipants: the bulk membership query ignores invite-created rows', async () => {
  await withPepper('p-participants-bulk-unverified', async () => {
    const { db } = await makeDb({ unverifiedMembers: ['u-invited'], receipts: [] });
    assert.deepEqual(await filterConversationParticipants(db, 'c1', ['u-invited']), []);
  });
});

test('filterConversationParticipants: fallback proofs are two batched queries, not one per candidate', async () => {
  await withPepper('p-participants', async () => {
    const ghosts = Array.from({ length: 20 }, (_, i) => `ghost-${i}`);
    const { db, calls } = await makeDb({ members: [], receipts: [] });
    assert.deepEqual(await filterConversationParticipants(db, 'c1', ghosts), []);
    assert.equal(calls.receipt, 1, 'one receipt query covers every candidate');
    assert.equal(calls.sessionKey, 1, 'one session-key query covers every candidate');
  });
});

test('filterConversationParticipants: every candidate is proven, including ones past the old eight-row cap', async () => {
  await withPepper('p-participants', async () => {
    const many = Array.from({ length: 20 }, (_, i) => `u-${i}`);
    const { db } = await makeDb({ receipts: many.slice(0, 10), sessionKeys: many.slice(10) });
    assert.deepEqual(await filterConversationParticipants(db, 'c1', many), many,
      'a 201 must not relay to fewer people than the sender listed');
  });
});

test('filterConversationParticipants: group targets with a row do not hit the fallback', async () => {
  await withPepper('p-participants', async () => {
    const members = Array.from({ length: 20 }, (_, i) => `u-${i}`);
    const { db, calls } = await makeDb({ members });
    const allowed = await filterConversationParticipants(db, 'c1', members);
    assert.deepEqual(allowed, members);
    assert.equal(calls.receipt, 0, 'every target is resolved by one membership query');
  });
});

test('filterConversationParticipants: empty input does not touch the DB', async () => {
  await withPepper('p-participants', async () => {
    const { db, calls } = await makeDb();
    assert.deepEqual(await filterConversationParticipants(db, 'c1', []), []);
    assert.equal(calls.membership, 0);
  });
});

test('recipient filter throws on a DB error (not success with no recipients)', async () => {
  await withPepper('p-participants-fail', async () => {
    const { db } = await makeDb({ members: ['u-a'] });
    const broken: ConversationParticipantDb = {
      ...db,
      userHiddenConversation: {
        async findMany () { throw new Error('db down'); },
      },
    };

    await assert.rejects(
      filterConversationParticipants(broken, 'c1', ['u-a', 'u-b']),
      /db down/,
      'the write path must fail visibly, not answer 201 without relay',
    );
    // The single-candidate gate stays fail-closed (no crash) for realtime events.
    assert.equal(await isConversationParticipant(broken, 'c1', 'u-a'), false);
  });
});

test('recipient filter uses the caller roster; only candidates outside it are queried', async () => {
  await withPepper('p-participants-reuse', async () => {
    const { db, calls } = await makeDb({ members: ['u-stranger'] });
    const allowed = await filterConversationParticipants(
      db,
      'c1',
      ['u-a', 'u-stranger'],
      new Set(['u-a']),
    );

    assert.deepEqual(allowed, ['u-a', 'u-stranger']);
    assert.equal(calls.membership, 1, 'only candidates outside the roster are checked');
  });
});
