// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

import {
  DEFAULT_TURN_TTL_SECONDS,
  MAX_TURN_TTL_SECONDS,
  MIN_TURN_TTL_SECONDS,
  buildTurnIceServers,
  clampTurnTtl,
  isCoturnConfigured,
  mintTurnCredential,
  parseTurnUrls,
} from '../src/utils/turnCredentials.js';

const SECRET = 'coturn-static-auth-secret-that-is-long';

function coturnExpectedCredential(secret: string, username: string): string {
  return createHmac('sha1', secret).update(username).digest('base64');
}

test('mintTurnCredential: username <expiry>:<tag> & credential HMAC-SHA1 base64', () => {
  const cred = mintTurnCredential({
    secret: SECRET,
    identityTag: 'tag-abc123',
    ttlSeconds: 600,
    nowSeconds: 1_700_000_000,
  });

  assert.equal(cred.expiresAt, 1_700_000_600);
  assert.equal(cred.username, '1700000600:tag-abc123');
  assert.equal(cred.credential, coturnExpectedCredential(SECRET, cred.username));
  assert.equal(cred.ttlSeconds, 600);
});

test('mintTurnCredential: raw userId never enters the username', () => {
  const userId = 'user-uuid-that-must-not-appear';
  const cred = mintTurnCredential({ secret: SECRET, identityTag: 'HASHED_TAG', nowSeconds: 1 });
  assert.ok(!cred.username.includes(userId));
  assert.ok(cred.username.endsWith(':HASHED_TAG'));
});

test('mintTurnCredential: empty secret/tag rejected (fail-closed)', () => {
  assert.throws(() => mintTurnCredential({ secret: '', identityTag: 'tag' }));
  assert.throws(() => mintTurnCredential({ secret: SECRET, identityTag: '' }));
});

test('clampTurnTtl clamps to a valid range and defaults on invalid values', () => {
  assert.equal(clampTurnTtl(undefined), DEFAULT_TURN_TTL_SECONDS);
  assert.equal(clampTurnTtl(null), DEFAULT_TURN_TTL_SECONDS);
  assert.equal(clampTurnTtl(Number.NaN), DEFAULT_TURN_TTL_SECONDS);
  assert.equal(clampTurnTtl(10), MIN_TURN_TTL_SECONDS);
  assert.equal(clampTurnTtl(600), 600);
  assert.equal(clampTurnTtl(10 * MAX_TURN_TTL_SECONDS), MAX_TURN_TTL_SECONDS);
  const cred = mintTurnCredential({ secret: SECRET, identityTag: 't', ttlSeconds: 5, nowSeconds: 0 });
  assert.equal(cred.expiresAt, MIN_TURN_TTL_SECONDS);
});

test('parseTurnUrls: only turn/turns, trim, dedup, drop garbage', () => {
  const urls = parseTurnUrls(
    'turn:turn.nyx.example:3478?transport=udp, turns:turn.nyx.example:5349\n' +
      'turn:turn.nyx.example:3478?transport=udp, https://wrong.place, stun:stun.nyx.example:3478'
  );
  assert.deepEqual(urls, [
    'turn:turn.nyx.example:3478?transport=udp',
    'turns:turn.nyx.example:5349',
  ]);
  assert.deepEqual(parseTurnUrls(undefined), []);
  assert.deepEqual(parseTurnUrls(''), []);
});

test('isCoturnConfigured needs a secret AND at least one URL', () => {
  assert.equal(isCoturnConfigured(SECRET, ['turn:x:3478']), true);
  assert.equal(isCoturnConfigured(undefined, ['turn:x:3478']), false);
  assert.equal(isCoturnConfigured('', ['turn:x:3478']), false);
  assert.equal(isCoturnConfigured(SECRET, []), false);
});

test('buildTurnIceServers: one multi-URL entry, empty urls → no entry', () => {
  const cred = mintTurnCredential({ secret: SECRET, identityTag: 't', ttlSeconds: 600, nowSeconds: 100 });
  const servers = buildTurnIceServers(['turn:a:3478', 'turns:a:5349'], cred);
  assert.equal(servers.length, 1);
  assert.deepEqual(servers[0]!.urls, ['turn:a:3478', 'turns:a:5349']);
  assert.equal(servers[0]!.username, cred.username);
  assert.equal(servers[0]!.credential, cred.credential);
  assert.deepEqual(buildTurnIceServers([], cred), []);
});
