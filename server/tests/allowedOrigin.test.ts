// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';

import { isAllowedOrigin } from '../src/utils/allowedOrigin.js';

const prod = { corsOrigin: 'https://app.example.com', isProd: true };
const dev = { corsOrigin: 'https://app.example.com', isProd: false };

test('NYX production origins are always accepted', () => {
  for (const origin of [
    'https://nyx.example',
    'https://api.nyx.example',
    'https://app.nyx.example',
    'https://rt.nyx.example',
    'https://storage.nyx.example',
  ]) {
    assert.equal(isAllowedOrigin(origin, prod), true, origin);
  }
});

test('extra CORS_ORIGIN accepted, foreign origins rejected', () => {
  assert.equal(isAllowedOrigin('https://app.example.com', prod), true);
  assert.equal(isAllowedOrigin('https://evil.example.org', prod), false);
});

test('localhost is only allowed outside production', () => {
  assert.equal(isAllowedOrigin('http://localhost:5173', prod), false);
  assert.equal(isAllowedOrigin('http://localhost:5173', dev), true);
  assert.equal(isAllowedOrigin('http://localhost:4173', dev), true);
});

test('a wildcard in CORS_ORIGIN only matches that domain', () => {
  const opts = { corsOrigin: 'https://*.example.com', isProd: true };
  assert.equal(isAllowedOrigin('https://chat.example.com', opts), true);
  assert.equal(isAllowedOrigin('https://example.com', opts), false);
  assert.equal(isAllowedOrigin('https://chat.example.com.evil.io', opts), false);
});

test('empty origin (no Origin header) accepted', () => {
  assert.equal(isAllowedOrigin('', prod), true);
});

test('an empty entry in CORS_ORIGIN does not become a wildcard', () => {
  const opts = { corsOrigin: ['', ''], isProd: true };
  assert.equal(isAllowedOrigin('https://evil.example.org', opts), false);
});

test('a wildcard entry must stay host-scoped, never allow-all', () => {
  for (const corsOrigin of [
    '*',
    'https://*',
    'http://*',
    'https://*example.com',
    'https://example.*',
    'https://*.',
    '*.example.com',
  ]) {
    const opts = { corsOrigin, isProd: true };
    assert.equal(isAllowedOrigin('https://evil.example.org', opts), false, corsOrigin);
    assert.equal(isAllowedOrigin('https://example.com', opts), false, corsOrigin);
  }
});

test('host-scoped wildcard covers subdomains and honours an explicit port', () => {
  const opts = { corsOrigin: 'https://*.example.com', isProd: true };
  assert.equal(isAllowedOrigin('https://chat.example.com', opts), true);
  assert.equal(isAllowedOrigin('https://a.b.example.com', opts), true);
  assert.equal(isAllowedOrigin('https://evil-example.com', opts), false);

  const withPort = { corsOrigin: 'https://*.example.com:8443', isProd: true };
  assert.equal(isAllowedOrigin('https://chat.example.com:8443', withPort), true);
  assert.equal(isAllowedOrigin('https://chat.example.com:9443', withPort), false);
  assert.equal(isAllowedOrigin('https://chat.example.com', withPort), false);
});
