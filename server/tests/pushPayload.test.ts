// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { buildPushPayload, buildPushChallengePayload } from '../src/utils/sendPushNotification.js';

test('[T3] push payload without conversation/message ids (encrypted path)', () => {
  const payload = buildPushPayload(
    {
      type: 'ENCRYPTED_MESSAGE',
      conversationId: 'conv-secret',
      data: { pushPayloadMap: { device1: 'opaque-cipher' } },
    },
    'opaque-cipher',
    'token-opaque'
  );
  const json = JSON.stringify(payload);
  assert.doesNotMatch(json, /conversationId|messageId|conv-secret/, 'no ids in the payload');
  assert.equal(payload.data.encryptedPushPayload, 'opaque-cipher');
  assert.equal(payload.data.pushToken, 'token-opaque', 'deep link over an opaque token');
  assert.equal(payload.type, 'ENCRYPTED_MESSAGE');
});

test('[T3] generic push payload is also only a "message present"', () => {
  const payload = buildPushPayload({ type: 'GENERIC_MESSAGE' }, undefined);
  assert.deepEqual(payload.data, {}, 'no extra data');
  assert.equal(payload.type, 'GENERIC_MESSAGE');
  assert.doesNotMatch(JSON.stringify(payload), /conversationId|messageId/);
});

test('[G] verification push carries only the challenge', () => {
  const challenge = 'ab'.repeat(32);
  const payload = buildPushChallengePayload(challenge);

  assert.equal(payload.type, 'PUSH_VERIFY');
  assert.deepEqual(payload.data, { challenge });
  assert.doesNotMatch(JSON.stringify(payload), /conversationId|messageId|pushToken|endpoint/i);
});

test('[G] message pushes read only verified subscriptions', () => {
  const source = readFileSync(
    new URL('../src/utils/sendPushNotification.ts', import.meta.url),
    'utf8',
  );
  assert.match(source, /verifiedAt: \{ not: null \}/);
});
