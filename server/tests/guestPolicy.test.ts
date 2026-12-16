// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BURNER_EVENT_RATE_LIMIT,
  GUEST_CHAT_RATE_LIMIT,
  GUEST_MAX_RECIPIENTS,
  MAX_RECIPIENTS,
  maxRecipientsFor,
} from '../src/utils/guestPolicy.js';

test('guests may only name a few recipients, normal accounts stay at 500', () => {
  assert.equal(maxRecipientsFor('guest_1a2b3c4d'), GUEST_MAX_RECIPIENTS);
  assert.equal(maxRecipientsFor('9f1c2d3e-aaaa-bbbb-cccc-1234567890ab'), MAX_RECIPIENTS);
  assert.ok(GUEST_MAX_RECIPIENTS < MAX_RECIPIENTS);
});

test('the guest chat quota is smaller than a normal account (120/minute)', () => {
  assert.ok(GUEST_CHAT_RATE_LIMIT.limit < 120);
  assert.equal(GUEST_CHAT_RATE_LIMIT.windowSeconds, 60);
});

test('burner events have their own limit (fan-out to all room members)', () => {
  assert.ok(BURNER_EVENT_RATE_LIMIT.limit > 0);
  assert.ok(BURNER_EVENT_RATE_LIMIT.limit < 120);
});
