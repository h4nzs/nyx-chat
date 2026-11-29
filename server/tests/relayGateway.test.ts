// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/10 §10.10 · docs/43 §43.6.5] Proses relay WSS terpisah.
 *
 * Yang dikunci di sini adalah **kontrak pemisahan**, bukan wiring socket.io
 * (itu butuh Redis + DB hidup):
 *
 *   1. relay memakai gateway yang SAMA (`attachWssGateway`) — tidak ada daftar
 *      event kedua yang bisa menyimpang dari jalur WT;
 *   2. relay tidak pernah memanggil `initializeRedisBridge()` — langganan
 *      `nyx:upstream:*` hanya boleh satu proses, kalau tidak pesan klien WT
 *      diproses dua kali;
 *   3. switch `WSS_GATEWAY=relay` nyata dipakai entry API, dengan default
 *      `api` supaya deployment satu-proses tidak kehilangan realtime;
 *   4. port relay/metrik fail-closed saat env-nya cacat.
 */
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

test('relay: port/host default loopback 4001, override env dibaca apa adanya', () => {
  assert.deepEqual(relayListenOptions({}), { port: DEFAULT_RELAY_PORT, host: '127.0.0.1' });
  assert.deepEqual(relayListenOptions({ RELAY_PORT: '15001', RELAY_HOST: '0.0.0.0' }), {
    port: 15001,
    host: '0.0.0.0',
  });
  // Host kosong jatuh ke loopback, bukan "semua interface".
  assert.equal(relayListenOptions({ RELAY_HOST: '   ' }).host, '127.0.0.1');
});

test('relay: RELAY_PORT cacat ditolak, bukan diganti diam-diam', () => {
  for (const bad of ['0', '-1', '70000', 'abc', '']) {
    assert.throws(() => relayListenOptions({ RELAY_PORT: bad }), /RELAY_PORT tidak sah/, bad);
  }
});

test('relay: WSS_GATEWAY=relay melepas gateway dari API; default tetap di API', () => {
  assert.equal(attachWssInApi({}), true, 'tanpa env, deployment satu-proses tetap punya gateway');
  assert.equal(attachWssInApi({ WSS_GATEWAY: 'api' }), true);
  assert.equal(attachWssInApi({ WSS_GATEWAY: ' RELAY ' }), false, 'trim + case-insensitive');
});

test('relay: exporter metrik memakai port sendiri (9466), bukan 9464 API', () => {
  const env = relayMetricsEnv({});
  assert.equal(env.METRICS_PORT, String(DEFAULT_RELAY_METRICS_PORT));
  assert.equal(env.NODE_APP_INSTANCE, '0', 'relay bukan pm2 cluster');
  assert.equal(relayMetricsEnv({ RELAY_METRICS_PORT: '0' }).METRICS_PORT, '0');
  assert.equal(relayMetricsEnv({ RELAY_METRICS_PORT: '19466' }).METRICS_PORT, '19466');
  // Tidak boleh memutasi process.env milik pemanggil.
  const source = { RELAY_PORT: '4001' };
  relayMetricsEnv(source);
  assert.deepEqual(source, { RELAY_PORT: '4001' });
});

test('relay: memakai gateway bersama, bukan daftar event sendiri', () => {
  assert.match(relaySource, /attachWssGateway\(server\)/, 'relay harus memanggil gateway bersama');
  assert.match(relaySource, /closeWssGateway\(\)/, 'shutdown harus menguras socket');
  // Nama event tidak boleh muncul di relay: satu sumber kebenaran ada di
  // gateway.ts, dan daftar kedua adalah cara paling mudah kehilangan paritas.
  for (const event of ['message:send', 'presence:update', 'message:new', 'webrtc:secure_signal']) {
    assert.ok(
      !relaySource.includes(`'${event}'`),
      `relay memuat nama event ${event} — paritas harus lewat gateway.ts`
    );
  }
  assert.doesNotMatch(relaySource, /from 'express'/, 'relay bukan API Express');
  // Tabel yang dipakai relay (via gateway) = jalur tetap + seluruh KEY_SYNC.
  assert.equal(wssInboundTable().length, WSS_FIXED_EVENTS.length + WSS_KEYS_SYNC_EVENTS.length);
});

test('relay: tidak berlangganan nyx:upstream (pesan WT tidak diproses dua kali)', () => {
  // Komentar boleh menyebut nama fungsinya; yang dilarang adalah panggilan.
  assert.doesNotMatch(
    relaySource,
    /initializeRedisBridge\s*\(/,
    'initializeRedisBridge juga subscribe nyx:upstream:* — hanya proses API boleh'
  );
  assert.match(relaySource, /connectRelayPublishClient/, 'relay hanya butuh klien publish Redis');
});

test('entry API: switch WSS_GATEWAY benar-benar dipakai (bukan flag mati)', () => {
  assert.match(apiEntrySource, /attachWssInApi\(\)/, 'index.ts harus memeriksa switch');
  assert.match(
    apiEntrySource,
    /if \(attachWssInApi\(\)\) \{\s*attachWssGateway\(httpServer\)/,
    'gateway dipasang kondisional'
  );
});
