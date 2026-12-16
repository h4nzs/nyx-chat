// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  DEFAULT_RELAY_METRICS_PORT,
  DEFAULT_RELAY_PORT,
  attachWssInApi,
  relayListenOptions,
  relayMetricsEnv,
} from '../src/realtime/relay.js';
import {
  WSS_FIXED_EVENTS,
  WSS_KEYS_SYNC_EVENTS,
  wssInboundTable,
} from '../src/realtime/gateway.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const relaySource = readFileSync(path.join(here, '../src/realtime/relay.ts'), 'utf8');
const apiEntrySource = readFileSync(path.join(here, '../src/index.ts'), 'utf8');

test('relay: default port/host loopback 4001, env overrides read as-is', () => {
  assert.deepEqual(relayListenOptions({}), { port: DEFAULT_RELAY_PORT, host: '127.0.0.1' });
  assert.deepEqual(relayListenOptions({ RELAY_PORT: '15001', RELAY_HOST: '0.0.0.0' }), {
    port: 15001,
    host: '0.0.0.0',
  });
  assert.equal(relayListenOptions({ RELAY_HOST: '   ' }).host, '127.0.0.1');
});

test('relay: malformed RELAY_PORT rejected, not silently replaced', () => {
  for (const bad of ['0', '-1', '70000', 'abc', '']) {
    assert.throws(() => relayListenOptions({ RELAY_PORT: bad }), /invalid RELAY_PORT/, bad);
  }
});

test('relay: WSS_GATEWAY=relay detaches the gateway from the API; default stays in the API', () => {
  assert.equal(attachWssInApi({}), true, 'without env, single-process deployments still have a gateway');
  assert.equal(attachWssInApi({ WSS_GATEWAY: 'api' }), true);
  assert.equal(attachWssInApi({ WSS_GATEWAY: ' RELAY ' }), false, 'trim + case-insensitive');
});

test('relay: the metrics exporter uses its own port (9466), not API 9464', () => {
  const env = relayMetricsEnv({});
  assert.equal(env.METRICS_PORT, String(DEFAULT_RELAY_METRICS_PORT));
  assert.equal(env.NODE_APP_INSTANCE, '0', 'the relay is not a pm2 cluster');
  assert.equal(relayMetricsEnv({ RELAY_METRICS_PORT: '0' }).METRICS_PORT, '0');
  assert.equal(relayMetricsEnv({ RELAY_METRICS_PORT: '19466' }).METRICS_PORT, '19466');
  const source = { RELAY_PORT: '4001' };
  relayMetricsEnv(source);
  assert.deepEqual(source, { RELAY_PORT: '4001' });
});

test('relay: uses the shared gateway, not its own event list', () => {
  assert.match(relaySource, /attachWssGateway\(server\)/, 'relay must call the shared gateway');
  assert.match(relaySource, /closeWssGateway\(\)/, 'shutdown must drain sockets');
  for (const event of ['message:send', 'message:new', 'webrtc:secure_signal']) {
    assert.ok(
      !relaySource.includes(`'${event}'`),
      `relay contains event name ${event} — parity must go through gateway.ts`
    );
  }
  assert.doesNotMatch(relaySource, /from 'express'/, 'the relay is not an Express API');
  assert.equal(wssInboundTable().length, WSS_FIXED_EVENTS.length + WSS_KEYS_SYNC_EVENTS.length);
});

test('relay: does not subscribe to nyx:upstream (WT messages are not processed twice)', () => {
  assert.doesNotMatch(
    relaySource,
    /initializeRedisBridge\s*\(/,
    'initializeRedisBridge also subscribes nyx:upstream:* — only the API process may'
  );
  assert.match(relaySource, /connectRelayPublishClient/, 'relay only needs a Redis publish client');
});

test('API entry: the WSS_GATEWAY switch is really used (not a dead flag)', () => {
  assert.match(apiEntrySource, /attachWssInApi\(\)/, 'index.ts must check the switch');
  assert.match(
    apiEntrySource,
    /if \(attachWssInApi\(\)\) \{\s*attachWssGateway\(httpServer\)/,
    'gateway dipasang kondisional'
  );
});
