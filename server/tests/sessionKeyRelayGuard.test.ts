// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  clearAtRestSecretCacheForTests,
  conversationScopedTag,
  sealAtRest,
} from '../src/utils/atRestSecrets.js';
import {
  authorizeInitialSessionKeys,
  authorizeSessionKeyRelay,
  MAX_INITIAL_SESSION_KEYS,
  MAX_RELAY_KEYS,
  type SessionKeyRelayGuardDb,
} from '../src/utils/sessionKeyRelayGuard.js';

process.env.NYX_AT_REST_PEPPER = 'session-key-guard-pepper-'.padEnd(64, 'k');
clearAtRestSecretCacheForTests();

const CONV = 'conv-1';
const KEY = 'a'.repeat(44);

interface FakeOpts {
  members?: string[];
  receipts?: string[];
  devices?: Record<string, string>;
  issuedByServerDeviceIds?: string[];
  enrolledDeviceIds?: string[];
}

async function makeDb (opts: FakeOpts = {}) {
  const sealed = new Map<string, string>();
  for (const member of opts.members ?? []) sealed.set(await sealAtRest(member), member);
  const receiptTags = new Set((opts.receipts ?? []).map((u) => conversationScopedTag(CONV, u)));
  const devices = opts.devices ?? {};
  const calls = { receipts: 0, devices: 0, members: 0 };

  const db = {
    userHiddenConversation: {
      async findMany (args: { where: { conversationId?: string; userId?: { in?: string[] } } }) {
        calls.members += 1;
        const { where } = args;
        if (where.conversationId !== CONV) return [];
        return (where.userId?.in ?? [])
          .filter((candidate) => sealed.has(candidate))
          .map((userId) => ({ userId }));
      },
      async findFirst () { return null; },
    },
    receiptBatch: {
      async findMany (args: { where: { conversationId?: string; readerTag?: { in?: string[] } } }) {
        calls.receipts += 1;
        const { where } = args;
        if (where.conversationId !== CONV) return [];
        const wanted = new Set(where.readerTag?.in ?? []);
        const found: Array<{ readerTag: string }> = [];
        for (const userId of opts.receipts ?? []) {
          const tag = conversationScopedTag(CONV, userId);
          if (wanted.has(tag) && receiptTags.has(tag)) found.push({ readerTag: tag });
        }
        return found;
      },
    },
    device: {
      async findMany (args: { where: { id?: { in?: string[] } } }) {
        calls.devices += 1;
        return (args.where.id?.in ?? [])
          .filter((id) => typeof devices[id] === 'string')
          .map((id) => ({ id, userId: devices[id]! }));
      },
    },
    sessionKey: {
      async findMany (args: {
        where: { conversationId?: string; issuedByServer?: boolean; deviceId?: { in?: string[] } }
      }) {
        const { where } = args;
        if (where.conversationId !== CONV) return [];
        if (where.issuedByServer === true) {
          return (opts.issuedByServerDeviceIds ?? [])
            .filter((id) => typeof devices[id] === 'string')
            .map((id) => ({ device: { userId: devices[id]! } }));
        }
        const wanted = new Set(where.deviceId?.in ?? []);
        return (opts.enrolledDeviceIds ?? [])
          .filter((id) => wanted.has(id))
          .map((deviceId) => ({ deviceId }));
      },
    },
  };

  return { db: db as unknown as SessionKeyRelayGuardDb, calls };
}

const keysFor = (...deviceIds: string[]) =>
  deviceIds.map((deviceId) => ({ deviceId, encryptedKey: KEY }));

test('N3-01: a user outside the conversation must not write SessionKey (403, no write)', async () => {
  const { db, calls } = await makeDb({
    members: ['u-a', 'u-b'],
    devices: { 'dev-attacker': 'u-attacker' },
  });

  const decision = await authorizeSessionKeyRelay(db, {
    conversationId: CONV,
    callerId: 'u-attacker',
    sessionId: 'sess-1',
    keys: keysFor('dev-attacker'),
  });

  assert.equal(decision.ok, false);
  if (decision.ok) return;
  assert.equal(decision.status, 403);
  assert.match(decision.error, /SESSION_KEY_NOT_PARTICIPANT/);
  assert.equal(calls.devices, 0, 'stops before touching the device table');
});

test('N3-01: a participant via membership row may write for their own device', async () => {
  const { db } = await makeDb({
    members: ['u-a', 'u-b'],
    devices: { 'dev-a1': 'u-a', 'dev-a2': 'u-a' },
  });

  const decision = await authorizeSessionKeyRelay(db, {
    conversationId: CONV,
    callerId: 'u-a',
    sessionId: 'sess-1',
    keys: keysFor('dev-a1', 'dev-a2'),
  });

  assert.equal(decision.ok, true);
  if (!decision.ok) return;
  assert.deepEqual(decision.keys.map((k) => k.deviceId), ['dev-a1', 'dev-a2']);
});

test('N3-01: 1:1 may use receipt proof (no membership row)', async () => {
  const { db } = await makeDb({
    receipts: ['u-a', 'u-b'],
    devices: { 'dev-a1': 'u-a', 'dev-b1': 'u-b' },
    enrolledDeviceIds: ['dev-b1'],
  });

  const decision = await authorizeSessionKeyRelay(db, {
    conversationId: CONV,
    callerId: 'u-a',
    sessionId: 'sess-1',
    keys: keysFor('dev-a1', 'dev-b1'),
  });

  assert.equal(decision.ok, true);
});

test('N3-01: another person\'s device never in the conversation is rejected', async () => {
  const { db } = await makeDb({
    members: ['u-a', 'u-b'],
    devices: { 'dev-a1': 'u-a', 'dev-victim': 'u-victim' },
  });

  const decision = await authorizeSessionKeyRelay(db, {
    conversationId: CONV,
    callerId: 'u-a',
    sessionId: 'sess-1',
    keys: keysFor('dev-a1', 'dev-victim'),
  });

  assert.equal(decision.ok, false);
  if (decision.ok) return;
  assert.equal(decision.status, 403);
  assert.match(decision.error, /SESSION_KEY_NOT_ENROLLED/);
});

test('N3-01: a registered device of a non-participant is still rejected (legacy row)', async () => {
  const { db } = await makeDb({
    members: ['u-a', 'u-b'],
    devices: { 'dev-a1': 'u-a', 'dev-victim': 'u-victim' },
    enrolledDeviceIds: ['dev-victim'],
  });

  const decision = await authorizeSessionKeyRelay(db, {
    conversationId: CONV,
    callerId: 'u-a',
    sessionId: 'sess-1',
    keys: keysFor('dev-a1', 'dev-victim'),
  });

  assert.equal(decision.ok, false);
  if (decision.ok) return;
  assert.match(decision.error, /SESSION_KEY_UNKNOWN_PEER/);
});

test('N3-01: bootstrapping proof = a SessionKey row the server wrote at creation', async () => {
  const { db } = await makeDb({
    devices: { 'dev-a1': 'u-a' },
    issuedByServerDeviceIds: ['dev-a1'],
    enrolledDeviceIds: ['dev-a1'],
  });

  const decision = await authorizeSessionKeyRelay(db, {
    conversationId: CONV,
    callerId: 'u-a',
    sessionId: 'sess-1',
    keys: keysFor('dev-a1'),
  });

  assert.equal(decision.ok, true);
});

test('N3-01: the caller\'s own device needs no registered row, but the caller must still be proven', async () => {
  const { db } = await makeDb({ devices: { 'dev-a1': 'u-a' } });

  const decision = await authorizeSessionKeyRelay(db, {
    conversationId: CONV,
    callerId: 'u-a',
    sessionId: 'sess-1',
    keys: keysFor('dev-a1'),
  });

  assert.equal(decision.ok, false);
  if (decision.ok) return;
  assert.match(decision.error, /SESSION_KEY_NOT_PARTICIPANT/);
});

test('N3-01: unregistered deviceId rejected', async () => {
  const { db } = await makeDb({
    members: ['u-a'],
    devices: { 'dev-a1': 'u-a' },
  });

  const decision = await authorizeSessionKeyRelay(db, {
    conversationId: CONV,
    callerId: 'u-a',
    sessionId: 'sess-1',
    keys: keysFor('dev-a1', 'dev-ghost'),
  });

  assert.equal(decision.ok, false);
  if (decision.ok) return;
  assert.match(decision.error, /SESSION_KEY_UNKNOWN_DEVICE/);
});

test('N3-01: payload is limited and validated (cap, base64url, sessionId)', async () => {
  const { db } = await makeDb({ members: ['u-a'], devices: { 'dev-a1': 'u-a' } });
  const base = { conversationId: CONV, callerId: 'u-a', sessionId: 'sess-1' };

  const tooMany = await authorizeSessionKeyRelay(db, {
    ...base,
    keys: Array.from({ length: MAX_RELAY_KEYS + 1 }, (_, i) => ({ deviceId: `d${i}`, encryptedKey: KEY })),
  });
  assert.equal(tooMany.ok, false);
  if (!tooMany.ok) assert.equal(tooMany.status, 400);

  const badShape = await authorizeSessionKeyRelay(db, {
    ...base,
    keys: [{ deviceId: 'dev-a1', encryptedKey: 'not/base64url!' }],
  });
  assert.equal(badShape.ok, false);

  const badSession = await authorizeSessionKeyRelay(db, { ...base, sessionId: '', keys: keysFor('dev-a1') });
  assert.equal(badSession.ok, false);

  const notArray = await authorizeSessionKeyRelay(db, { ...base, keys: 'nope' });
  assert.equal(notArray.ok, false);
});


test('N4-01: initialSession rejects devices of people outside the conversation', async () => {
  const { db } = await makeDb({ devices: { 'dev-a1': 'u-a', 'dev-victim': 'u-victim' } });

  const decision = await authorizeInitialSessionKeys(db, {
    allowedUserIds: ['u-a', 'u-b'],
    initialKeysPerDevice: { 'dev-a1': KEY, 'dev-victim': KEY },
  });

  assert.equal(decision.ok, false);
  if (decision.ok) return;
  assert.equal(decision.status, 403);
  assert.match(decision.error, /SESSION_KEY_FOREIGN_DEVICE/);
});

test('N4-01: initialSession accepts participant devices (creator + peer)', async () => {
  const { db } = await makeDb({ devices: { 'dev-a1': 'u-a', 'dev-b1': 'u-b' } });

  const decision = await authorizeInitialSessionKeys(db, {
    allowedUserIds: ['u-a', 'u-b'],
    initialKeysPerDevice: { 'dev-a1': KEY, 'dev-b1': KEY },
    initiatorCiphertextsPerDevice: { 'dev-a1': KEY },
  });

  assert.equal(decision.ok, true);
  if (!decision.ok) return;
  assert.deepEqual(decision.entries.map((e) => e.deviceId), ['dev-a1', 'dev-b1']);
  assert.equal(decision.entries[0]!.initiatorCiphertexts, KEY);
  assert.equal(decision.entries[1]!.initiatorCiphertexts, null);
});

test('N4-01: initialSession rejects ghost deviceIds, bad base64, and an empty list', async () => {
  const { db } = await makeDb({ devices: { 'dev-a1': 'u-a' } });

  const ghost = await authorizeInitialSessionKeys(db, {
    allowedUserIds: ['u-a'],
    initialKeysPerDevice: { 'dev-ghost': KEY },
  });
  assert.equal(ghost.ok, false);
  if (!ghost.ok) assert.match(ghost.error, /SESSION_KEY_UNKNOWN_DEVICE/);

  const badB64 = await authorizeInitialSessionKeys(db, {
    allowedUserIds: ['u-a'],
    initialKeysPerDevice: { 'dev-a1': 'not/base64!' },
  });
  assert.equal(badB64.ok, false);
  if (!badB64.ok) assert.equal(badB64.status, 400);

  const empty = await authorizeInitialSessionKeys(db, {
    allowedUserIds: ['u-a'],
    initialKeysPerDevice: {},
  });
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.match(empty.error, /INITIAL_SESSION_EMPTY/);
});

test('N4-01: initialSession limits the number of devices', async () => {
  const devices: Record<string, string> = {};
  const initialKeysPerDevice: Record<string, string> = {};
  for (let i = 0; i <= MAX_INITIAL_SESSION_KEYS; i += 1) {
    devices[`dev-${i}`] = 'u-a';
    initialKeysPerDevice[`dev-${i}`] = KEY;
  }
  const { db } = await makeDb({ devices });

  const decision = await authorizeInitialSessionKeys(db, {
    allowedUserIds: ['u-a'],
    initialKeysPerDevice,
  });

  assert.equal(decision.ok, false);
  if (decision.ok) return;
  assert.equal(decision.status, 400);
  assert.match(decision.error, /too many initial keys/);
});

test('N3-01: duplicate deviceIds in one request are merged (no double write)', async () => {
  const { db } = await makeDb({ members: ['u-a'], devices: { 'dev-a1': 'u-a' } });

  const decision = await authorizeSessionKeyRelay(db, {
    conversationId: CONV,
    callerId: 'u-a',
    sessionId: 'sess-1',
    keys: keysFor('dev-a1', 'dev-a1', 'dev-a1'),
  });

  assert.equal(decision.ok, true);
  if (!decision.ok) return;
  assert.equal(decision.keys.length, 1);
});
