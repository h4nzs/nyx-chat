// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (...parts: string[]) => readFileSync(path.join(here, ...parts), 'utf8');

const app = () => read('../src/app.ts');

test('T4: stack fingerprint headers are not set by Express or nginx', () => {
  const server = app();
  for (const header of ['X-Edge-Relay', 'X-Sec-Protocol', 'X-Powered-By']) {
    assert.doesNotMatch(
      server,
      new RegExp(`res\\.setHeader\\('${header}'`),
      `${header} must not be set by Express`
    );
  }
  assert.match(server, /app\.disable\('x-powered-by'\)/, 'Express still disables the default');

  const nginx = read('../../ops/nginx/nyx.conf');
  for (const header of ['X-Edge-Relay', 'X-Sec-Protocol', 'X-Powered-By']) {
    assert.doesNotMatch(
      nginx,
      new RegExp(`add_header ${header}`),
      `${header} must not be set by nginx`
    );
  }
});

test('T5: gateway & Redis logs use identityTag, not raw userId', () => {
  const gateway = read('../src/realtime/gateway.ts');
  assert.match(gateway, /Handler \$\{event\} failed for user \$\{identityTag\(userId\)\}/);
  assert.doesNotMatch(gateway, /console\.error\([^\n]*user \$\{userId\}/, 'no raw userId');

  const bridge = read('../src/network/redisBridge.ts');
  assert.doesNotMatch(
    bridge,
    /console\.(?:warn|error)\([^\n]*\$\{userId\}/,
    'all logs mentioning a user use a tag'
  );
  assert.doesNotMatch(
    bridge,
    /Error processing upstream message:', error/,
    'error objects from upstream payloads are not printed'
  );
  assert.match(bridge, /Failed to process upstream message \(op \$\{relayOpLabel\(channel\)\}\)/);
  assert.match(bridge, /console\.(?:warn|error)\([^\n]*identityTag\(userId\)/);

  const users = read('../src/routes/users.ts');
  assert.doesNotMatch(users, /console\.log\([^\n]*\$\{userId\}/);
});

test('T6: /api is not compressed (BREACH), static assets still are', () => {
  const server = app();
  assert.doesNotMatch(server, /app\.use\(compression\(\)\)/, 'no global compression without a filter');
  assert.match(server, /compression\(\{/, 'compression uses a filter');
  assert.match(server, /!req\.path\.startsWith\('\/api'\)\s*&&\s*compression\.filter\(req, res\)/);
});

test('T7: the TURN example prefers turns: and notes the coturn residual', () => {
  const envExample = read('../../.env.example');
  const line = envExample.match(/^TURN_URLS=(.*)$/m)?.[1] ?? '';
  assert.ok(line.startsWith('turns:'), 'TLS didahulukan');
  assert.ok(
    line.indexOf('turns:') < line.indexOf('turn:'),
    'plaintext UDP must not come first'
  );
  assert.match(envExample, /still sees the peer IP/, 'the residual is documented');
});
