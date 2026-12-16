// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { clientIpTag, clientRateLimitTag, ohttpTokenSubjectTag } from '../src/utils/clientIp.js';
import {
  OHTTP_CLIENT_TAG_HEADER,
  OHTTP_INTERNAL_HEADER,
  classifyOhttpClientTag,
  relayClientTag,
  setOhttpInternalToken,
} from '../src/ohttp/clientTag.js';
import { OHTTP_CLIENT_TAG, incCounter, renderMetricsText, resetMetricsForTests } from '../src/utils/metrics.js';
import { signOhttpToken } from '../src/utils/ohttpToken.js';
import { signAccessToken } from '../src/utils/jwt.js';

const ip = (address: string) => ({ headers: {}, ip: address }) as never;
const ipWithAuth = (address: string, authorization: string) =>
  ({ headers: { authorization }, ip: address }) as never;

test('two different OHTTP tokens (same loopback IP) → different buckets', () => {
  const tokenA = signOhttpToken({ userId: 'user-a', jti: 'a' });
  const tokenB = signOhttpToken({ userId: 'user-b', jti: 'b' });

  const tagA = clientRateLimitTag(ipWithAuth('127.0.0.1', `Bearer ${tokenA}`));
  const tagB = clientRateLimitTag(ipWithAuth('127.0.0.1', `Bearer ${tokenB}`));

  assert.notEqual(tagA, tagB);
  assert.equal(tagA.length, 64);
  assert.ok(!tagA.includes('user-a'));
});

test('the same OHTTP token from different IPs stays one bucket (per account)', () => {
  const token = signOhttpToken({ userId: 'user-a', jti: 'a' });
  const fromCf = clientRateLimitTag({
    headers: { authorization: `Bearer ${token}`, 'cf-connecting-ip': '203.0.113.7' },
    ip: '127.0.0.1',
  } as never);
  const fromOther = clientRateLimitTag({
    headers: { authorization: `Bearer ${token}`, 'cf-connecting-ip': '198.51.100.9' },
    ip: '127.0.0.1',
  } as never);
  assert.equal(fromCf, fromOther);
});

test('a regular session token and a broken token fall back to the IP tag', () => {
  const sessionToken = signAccessToken({ id: 'user-a', scope: 'session' }, { expiresIn: '5m' });
  assert.equal(ohttpTokenSubjectTag(ipWithAuth('127.0.0.1', `Bearer ${sessionToken}`)), undefined);
  assert.equal(
    clientRateLimitTag(ipWithAuth('127.0.0.1', `Bearer ${sessionToken}`)),
    clientIpTag(ip('127.0.0.1'))
  );

  assert.equal(clientRateLimitTag(ipWithAuth('127.0.0.1', 'Bearer not-jwt')), clientIpTag(ip('127.0.0.1')));
  assert.equal(clientRateLimitTag(ip('127.0.0.1')), clientIpTag(ip('127.0.0.1')));
});

test('non-OHTTP traffic is still split per IP', () => {
  assert.notEqual(clientRateLimitTag(ip('203.0.113.7')), clientRateLimitTag(ip('198.51.100.9')));
});

const INTERNAL = 'i'.repeat(48);

const relayRequest = (tag: string, internal = INTERNAL, address = '127.0.0.1') =>
  ({
    headers: { [OHTTP_INTERNAL_HEADER]: internal, [OHTTP_CLIENT_TAG_HEADER]: tag },
    ip: address,
  }) as never;

test('[N9-01] two different relay clients (same loopback IP) → different buckets', () => {
  setOhttpInternalToken(INTERNAL);
  try {
    const tagA = relayClientTag(INTERNAL, '203.0.113.7');
    const tagB = relayClientTag(INTERNAL, '198.51.100.9');
    assert.notEqual(tagA, tagB);

    const bucketA = clientRateLimitTag(relayRequest(tagA));
    const bucketB = clientRateLimitTag(relayRequest(tagB));
    assert.notEqual(bucketA, bucketB);
    assert.notEqual(bucketA, clientIpTag(ip('127.0.0.1')));
    assert.equal(bucketA.length, 64);
    assert.ok(!bucketA.includes(tagA));

    assert.equal(clientRateLimitTag(relayRequest(tagA)), bucketA);
  } finally {
    setOhttpInternalToken(undefined);
  }
});

test('[N9-01] a tag without a valid internal token is NOT trusted (IP fallback)', () => {
  setOhttpInternalToken(INTERNAL);
  try {
    const tag = relayClientTag(INTERNAL, '203.0.113.7');
    assert.equal(
      clientRateLimitTag({ headers: { [OHTTP_CLIENT_TAG_HEADER]: tag }, ip: '127.0.0.1' } as never),
      clientIpTag(ip('127.0.0.1'))
    );
    assert.equal(
      clientRateLimitTag(relayRequest(tag, 'x'.repeat(48))),
      clientIpTag(ip('127.0.0.1'))
    );
  } finally {
    setOhttpInternalToken(undefined);
  }

  const tag = relayClientTag(INTERNAL, '203.0.113.7');
  assert.equal(clientRateLimitTag(relayRequest(tag)), clientIpTag(ip('127.0.0.1')));
});

test('[N9-01] the nyx_ohttp_client_tag_total metric distinguishes four states', () => {
  resetMetricsForTests();

  setOhttpInternalToken(undefined);
  assert.equal(classifyOhttpClientTag({ headers: {} } as never), 'no-token');

  setOhttpInternalToken(INTERNAL);
  try {
    assert.equal(classifyOhttpClientTag({ headers: {} } as never), 'untagged');
    assert.equal(
      classifyOhttpClientTag(relayRequest(relayClientTag(INTERNAL, '203.0.113.7'))),
      'tagged'
    );
    assert.equal(classifyOhttpClientTag(relayRequest('tag-palsu', 'x'.repeat(48))), 'untrusted');
    incCounter(OHTTP_CLIENT_TAG, { status: 'tagged' });
    incCounter(OHTTP_CLIENT_TAG, { status: 'untagged' });
    incCounter(OHTTP_CLIENT_TAG, { status: 'untrusted' });
  } finally {
    setOhttpInternalToken(undefined);
  }

  incCounter(OHTTP_CLIENT_TAG, { status: classifyOhttpClientTag({ headers: {} } as never) });

  const text = renderMetricsText();
  for (const status of ['tagged', 'untagged', 'untrusted', 'no-token']) {
    assert.match(text, new RegExp(`nyx_ohttp_client_tag_total\\{status="${status}"\\} 1`));
  }
  assert.ok(!text.includes(relayClientTag(INTERNAL, '203.0.113.7')));
});
