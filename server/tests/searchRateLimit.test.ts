// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Request } from 'express';
import { searchRateKey } from '../src/utils/searchRateKey.js';
import { identityTag } from '../src/utils/redisIdentity.js';
import { clientIpTag } from '../src/utils/clientIp.js';

function fakeRequest(userId?: string, ip = '203.0.113.9'): Request {
  return {
    user: userId ? { id: userId } : undefined,
    headers: { 'cf-connecting-ip': ip },
    ip,
  } as unknown as Request;
}

test('[docs/35 Phase 4] searchRateKey: per account, uses HMAC not raw userId', () => {
  const key = searchRateKey(fakeRequest('user-1'));
  assert.equal(key, identityTag('user-1'));
  assert.equal(key.includes('user-1'), false, 'raw userId must not appear in the Redis key');
  assert.match(key, /^[a-f0-9]{64}$/);
});

test('[docs/35 Phase 4] searchRateKey: different accounts → different keys even with the same IP', () => {
  const a = searchRateKey(fakeRequest('user-1'));
  const b = searchRateKey(fakeRequest('user-2'));
  assert.notEqual(a, b);
});

test('[docs/35 Phase 4] searchRateKey: no account → IP tag (not the raw address)', () => {
  const req = fakeRequest(undefined);
  const key = searchRateKey(req);
  assert.equal(key, clientIpTag(req));
  assert.equal(key.includes('203.0.113.9'), false, 'raw IP must not appear in the Redis key');
});
