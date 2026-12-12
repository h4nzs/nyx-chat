// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 C] View-once state moved from Postgres to Redis. What is locked here:
 *  - only recipients that pass the server participant proof are recorded, the
 *    sender is dropped, and every tag is `conversationScopedTag` (never a userId);
 *  - a message counts as complete only when the opened set catches up with the
 *    recorded recipient set, so the first open in a group deletes nothing;
 *  - a message without a recipient set (legacy, or Redis lost the key) never
 *    completes by guessing — it waits for `expiresAt`;
 *  - keys always carry a TTL, including a bad `expiresAt`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  clearAtRestSecretCacheForTests,
  conversationScopedTag,
  sealAtRest,
} from '../src/utils/atRestSecrets.js';
import {
  MAX_VIEW_ONCE_TTL_SECONDS,
  VIEW_ONCE_GRACE_SECONDS,
  isAddressedViewOnceRecipient,
  markViewOnceOpened,
  openedViewOnceIds,
  recordViewOnceRecipients,
  viewOnceOpenedKey,
  viewOnceRecipientsKey,
  viewOnceTtlSeconds,
  type ViewOnceMulti,
  type ViewOnceRedisClient,
} from '../src/utils/viewOnceState.js';

process.env.NYX_AT_REST_PEPPER = 'viewonce-test-pepper-'.padEnd(64, 'p');
clearAtRestSecretCacheForTests();

const CONV = 'c1';
const MESSAGE = 'm1';

interface FakeOpts {
  /** Members according to sealed membership rows. */
  members?: string[];
  /** Users with a receipt in this conversation. */
  receipts?: string[];
  /** Users with a device session key in this conversation. */
  sessionKeys?: string[];
}

async function makeDb (opts: FakeOpts = {}) {
  const sealed = new Map<string, string>();
  for (const member of opts.members ?? []) sealed.set(await sealAtRest(member), member);
  const receipts = new Set((opts.receipts ?? []).map((u) => conversationScopedTag(CONV, u)));
  const sessionKeys = new Set(opts.sessionKeys ?? []);

  return {
    userHiddenConversation: {
      async findMany (args: { where: { conversationId?: string; userId?: { in?: string[] } } }) {
        const { where } = args;
        if (where.conversationId !== CONV) return [];
        return (where.userId?.in ?? [])
          .filter((candidate) => sealed.has(candidate))
          .map((userId) => ({ userId }));
      },
      async findFirst () { return null; },
    },
    receiptBatch: {
      async findMany (args: { where: { readerTag?: { in?: string[] }; conversationId?: string } }) {
        const { where } = args;
        if (where.conversationId !== CONV) return [];
        return (where.readerTag?.in ?? [])
          .filter((tag) => receipts.has(tag))
          .map((readerTag) => ({ readerTag }));
      },
    },
    sessionKey: {
      async findMany (args: { where: { conversationId?: string; device?: { userId?: { in?: string[] } } } }) {
        const { where } = args;
        if (where.conversationId !== CONV) return [];
        return (where.device?.userId?.in ?? [])
          .filter((userId) => sessionKeys.has(userId))
          .map((userId) => ({ device: { userId } }));
      },
    },
  };
}

/** Minimal Map-backed Redis: just the set commands this module uses. */
function makeRedis () {
  const sets = new Map<string, Set<string>>();
  const expiries = new Map<string, number>();
  const sAdd = async (key: string, members: string[]) => {
    const set = sets.get(key) ?? new Set<string>();
    let added = 0;
    for (const member of members) {
      if (!set.has(member)) { set.add(member); added += 1; }
    }
    sets.set(key, set);
    return added;
  };
  const sIsMember = async (key: string, member: string) => (sets.get(key)?.has(member) ? 1 : 0);
  const sCard = async (key: string) => sets.get(key)?.size ?? 0;
  const expire = async (key: string, seconds: number) => { expiries.set(key, seconds); return 1; };
  /** MULTI is applied on `exec`, in order, like the real client. */
  const multi = (): ViewOnceMulti => {
    const ops: Array<() => Promise<unknown>> = [];
    const chain: ViewOnceMulti = {
      sAdd (key, members) { ops.push(() => sAdd(key, members)); return chain; },
      sIsMember (key, member) { ops.push(() => sIsMember(key, member)); return chain; },
      sCard (key) { ops.push(() => sCard(key)); return chain; },
      expire (key, seconds) { ops.push(() => expire(key, seconds)); return chain; },
      async exec () {
        const results: unknown[] = [];
        for (const op of ops) results.push(await op());
        return results;
      },
    };
    return chain;
  };
  const redis: ViewOnceRedisClient = {
    sAdd,
    sIsMember,
    sCard,
    async exists (key) {
      return sets.has(key) ? 1 : 0;
    },
    expire,
    async ttl (key) {
      return expiries.get(key) ?? (sets.has(key) ? -1 : -2);
    },
    multi,
  };
  return { redis, sets, expiries };
}

test('records only verified participants, without the sender, as opaque tags', async () => {
  const { redis, sets, expiries } = makeRedis();
  const db = await makeDb({ members: ['u2'], sessionKeys: ['u3'] });

  const count = await recordViewOnceRecipients(redis, db, {
    conversationId: CONV,
    messageId: MESSAGE,
    senderId: 'u-sender',
    recipients: ['u2', 'u3', 'u-evil', 'u-sender', 'u2'],
    expiresAt: new Date(Date.now() + 60_000),
  });

  assert.equal(count, 2, 'only valid participants are recorded, duplicates merged');
  const tags = [...(sets.get(viewOnceRecipientsKey(MESSAGE)) ?? [])].sort();
  assert.deepEqual(
    tags,
    [conversationScopedTag(CONV, 'u2'), conversationScopedTag(CONV, 'u3')].sort(),
    'tag = per-conversation HMAC, not the userId'
  );
  for (const tag of tags) {
    assert.ok(!tag.includes('u2') && !tag.includes('u3'), 'the tag never contains a userId');
  }
  assert.notEqual(
    conversationScopedTag(CONV, 'u2'),
    conversationScopedTag('c2', 'u2'),
    'tags differ per conversation, so chats cannot be correlated'
  );
  assert.ok(
    (expiries.get(viewOnceRecipientsKey(MESSAGE)) ?? 0) > VIEW_ONCE_GRACE_SECONDS,
    'the recipient set expires shortly after the message'
  );
});

test('token send drops the sender using the same tag namespace', async () => {
  const { redis, sets } = makeRedis();
  const db = await makeDb({ members: ['u1', 'u2'] });

  const count = await recordViewOnceRecipients(redis, db, {
    conversationId: CONV,
    messageId: MESSAGE,
    senderTag: conversationScopedTag(CONV, 'u1'),
    recipients: ['u1', 'u2'],
  });

  assert.equal(count, 1);
  assert.deepEqual(
    [...(sets.get(viewOnceRecipientsKey(MESSAGE)) ?? [])],
    [conversationScopedTag(CONV, 'u2')],
  );
});

test('no verified participant means no state is written', async () => {
  const { redis, sets } = makeRedis();
  const db = await makeDb({});

  const count = await recordViewOnceRecipients(redis, db, {
    conversationId: CONV,
    messageId: MESSAGE,
    senderId: 'u1',
    recipients: ['u-evil'],
  });

  assert.equal(count, 0);
  assert.equal(sets.size, 0, 'no key is created for an empty set');
});

test('addressed check falls back to null when the recipient set is missing', async () => {
  const { redis } = makeRedis();
  const db = await makeDb({ members: ['u2'] });

  assert.equal(
    await isAddressedViewOnceRecipient(redis, { messageId: 'unknown', conversationId: CONV, userId: 'u2' }),
    null,
    'no set means "unknown", never "not addressed"'
  );

  await recordViewOnceRecipients(redis, db, {
    conversationId: CONV,
    messageId: MESSAGE,
    senderId: 'u1',
    recipients: ['u2'],
  });

  assert.equal(
    await isAddressedViewOnceRecipient(redis, { messageId: MESSAGE, conversationId: CONV, userId: 'u2' }),
    true
  );
  assert.equal(
    await isAddressedViewOnceRecipient(redis, { messageId: MESSAGE, conversationId: CONV, userId: 'u3' }),
    false
  );
});

test('a group message completes only after every recipient opens it', async () => {
  const { redis } = makeRedis();
  const db = await makeDb({ members: ['u2', 'u3'] });
  await recordViewOnceRecipients(redis, db, {
    conversationId: CONV,
    messageId: MESSAGE,
    senderId: 'u1',
    recipients: ['u2', 'u3'],
    expiresAt: new Date(Date.now() + 60_000),
  });

  const first = await markViewOnceOpened(redis, { messageId: MESSAGE, conversationId: CONV, userId: 'u2' });
  assert.deepEqual(first, { recipients: 2, opened: 1, allOpened: false }, 'first open deletes nothing');

  // Opening twice must not advance the count.
  const again = await markViewOnceOpened(redis, { messageId: MESSAGE, conversationId: CONV, userId: 'u2' });
  assert.deepEqual(again, { recipients: 2, opened: 1, allOpened: false }, 'a repeat open is idempotent');

  const last = await markViewOnceOpened(redis, { messageId: MESSAGE, conversationId: CONV, userId: 'u3' });
  assert.deepEqual(last, { recipients: 2, opened: 2, allOpened: true }, 'the last open completes the message');
});

test('a message without a recipient set never completes by guessing', async () => {
  const { redis } = makeRedis();
  const state = await markViewOnceOpened(redis, {
    messageId: MESSAGE,
    conversationId: CONV,
    userId: 'u2',
    expiresAt: new Date(Date.now() + 60_000),
  });

  assert.deepEqual(state, { recipients: 0, opened: 1, allOpened: false });
});

test('opened ids are scoped to the reader', async () => {
  const { redis } = makeRedis();
  const db = await makeDb({ members: ['u2', 'u3'] });
  await recordViewOnceRecipients(redis, db, {
    conversationId: CONV,
    messageId: MESSAGE,
    senderId: 'u1',
    recipients: ['u2'],
  });
  await markViewOnceOpened(redis, { messageId: MESSAGE, conversationId: CONV, userId: 'u2' });

  const mine = await openedViewOnceIds(redis, { conversationId: CONV, userId: 'u2', messageIds: [MESSAGE, 'm2'] });
  assert.deepEqual([...mine], [MESSAGE]);

  // [docs/44 H] The token history route has no userId; it must see the same
  // opened record using the membership readerTag.
  const viaToken = await openedViewOnceIds(redis, {
    conversationId: CONV,
    readerTag: conversationScopedTag(CONV, 'u2'),
    messageIds: [MESSAGE],
  });
  assert.deepEqual([...viaToken], [MESSAGE], 'token read sees the socket open');

  const other = await openedViewOnceIds(redis, { conversationId: CONV, userId: 'u3', messageIds: [MESSAGE] });
  assert.equal(other.size, 0, 'another reader sees no opened state');
  assert.equal(viewOnceOpenedKey(MESSAGE), 'viewonce:m1:opened');
});

test('TTLs are always bounded, even for a missing or bad expiresAt', () => {
  assert.equal(viewOnceTtlSeconds(null), MAX_VIEW_ONCE_TTL_SECONDS);
  assert.equal(viewOnceTtlSeconds(new Date(Date.now() - 60_000)), MAX_VIEW_ONCE_TTL_SECONDS);
  assert.equal(
    viewOnceTtlSeconds(new Date(Date.now() + 3_600_000)),
    3600 + VIEW_ONCE_GRACE_SECONDS,
    'a live message keeps its state for one grace hour after expiry'
  );
});
