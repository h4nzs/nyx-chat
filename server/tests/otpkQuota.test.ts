// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  OTPK_FETCH_DAILY_MAX,
  OTPK_QUOTA_TTL_SECONDS,
  otpkQuotaKey,
  makeOtpkQuotaGate
} from '../src/utils/otpkQuota.js';

test('the OTPK quota key format uses a tag, not the raw userId', () => {
  const key = otpkQuotaKey('user-1', 'user-2');
  assert.match(key, /^otpkq:[a-f0-9]{64}:[a-f0-9]{64}$/);
  assert.ok(!key.includes('user-1') && !key.includes('user-2'), 'the raw userId must not be embedded');
  assert.equal(key, otpkQuotaKey('user-1', 'user-2'), 'deterministic per pair (idempotent counter)');
  assert.notEqual(key, otpkQuotaKey('user-1', 'user-3'), 'different pairs → different keys');
  assert.notEqual(key, otpkQuotaKey('user-2', 'user-1'), 'the direction is not swapped');
});

test('daily limit and TTL are exported with the right values', () => {
  assert.equal(OTPK_FETCH_DAILY_MAX, 30);
  assert.equal(OTPK_QUOTA_TTL_SECONDS, 86400);
});

test('the gate passes when every pair is still below the limit', async () => {
  const counts = new Map<string, number>();
  const gate = makeOtpkQuotaGate(async (key) => (counts.get(key) ?? 0) + 1);

  await assert.doesNotReject(() => gate('req', ['a', 'b']));
  await assert.doesNotReject(() => gate('req', ['a']));
});

test('the gate fails closed when any pair exceeds the daily limit', async () => {
  const counts = new Map<string, number>();
  counts.set(otpkQuotaKey('req', 'a'), OTPK_FETCH_DAILY_MAX);
  const gate = makeOtpkQuotaGate(async (key) => (counts.get(key) ?? 0) + 1);

  await assert.rejects(() => gate('req', ['a']), /quota exceeded/i);
});

test('other pairs are not blocked when one pair is over quota', async () => {
  const counts = new Map<string, number>();
  counts.set(otpkQuotaKey('req', 'a'), OTPK_FETCH_DAILY_MAX);
  const gate = makeOtpkQuotaGate(async (key) => (counts.get(key) ?? 0) + 1);

  await assert.rejects(() => gate('req', ['a', 'b']));
  await assert.doesNotReject(() => gate('req', ['b']));
});

test('NaN from Redis is fail-open (an infra error does not block)', async () => {
  const gate = makeOtpkQuotaGate(async () => Number.NaN);
  await assert.doesNotReject(() => gate('req', ['a']));
});
