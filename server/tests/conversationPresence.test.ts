// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationScopedTag, clearAtRestSecretCacheForTests, sealAtRest } from '../src/utils/atRestSecrets.js';
import { collectPresenceMembers, type ConversationPresenceDb } from '../src/utils/conversationPresence.js';

async function withPepper<T>(fn: () => T | Promise<T>): Promise<T> {
  const previous = process.env.NYX_AT_REST_PEPPER;
  process.env.NYX_AT_REST_PEPPER = 'presence-test-pepper';
  clearAtRestSecretCacheForTests();
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.NYX_AT_REST_PEPPER;
    else process.env.NYX_AT_REST_PEPPER = previous;
    clearAtRestSecretCacheForTests();
  }
}

test('presence members: sealed userIds resolve to conversation-scoped tags', async () => {
  await withPepper(async () => {
    const sealedA = await sealAtRest('u-a');
    const db = {
      conversation: { findUnique: async () => ({ groupState: null }) },
      userHiddenConversation: {
        findMany: async () => [
          { userId: sealedA, readerTag: 'tag-a' },
          { userId: 'not-a-sealed-value', readerTag: 'ignored' },
        ],
      },
      sessionKey: {
        findMany: async () => [{ device: { userId: 'u-b' } }],
      },
    } as unknown as ConversationPresenceDb;

    const members = await collectPresenceMembers(db, 'c1');
    assert.deepEqual(members, [
      { userId: 'u-a', tag: 'tag-a' },
      { userId: 'u-b', tag: conversationScopedTag('c1', 'u-b') },
    ]);
  });
});

test('presence members: a stored readerTag wins over a recomputed tag', async () => {
  await withPepper(async () => {
    const db = {
      conversation: { findUnique: async () => ({ groupState: null }) },
      userHiddenConversation: {
        findMany: async () => [{ userId: await sealAtRest('u-a'), readerTag: 'stored-tag' }],
      },
      sessionKey: { findMany: async () => [] },
    } as unknown as ConversationPresenceDb;

    const members = await collectPresenceMembers(db, 'c1');
    assert.equal(members[0]?.tag, 'stored-tag');
  });
});

test('presence members: a group does not resurrect kicked members from old session keys', async () => {
  await withPepper(async () => {
    let sessionsQueried = false;
    const db = {
      conversation: { findUnique: async () => ({ groupState: { conversationId: 'c1' } }) },
      userHiddenConversation: {
        findMany: async () => [{ userId: await sealAtRest('u-a'), readerTag: 'tag-a' }],
      },
      sessionKey: {
        findMany: async () => {
          sessionsQueried = true;
          return [{ device: { userId: 'u-kicked' } }];
        },
      },
    } as unknown as ConversationPresenceDb;

    const members = await collectPresenceMembers(db, 'c1');
    assert.deepEqual(members, [{ userId: 'u-a', tag: 'tag-a' }]);
    assert.equal(sessionsQueried, false);
  });
});
