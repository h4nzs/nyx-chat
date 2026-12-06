// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [AUDIT 2026-12-06 — upstream fan-out] Klaim kepemilikan frame WebTransport.
 *
 * Semua worker API berlangganan `nyx:upstream:*`, jadi tanpa klaim satu frame
 * dikerjakan N kali (N cek perangkat/ban, N query conversation, ACK ganda) dan
 * opcode tanpa dedupe (typing, WEBRTC_SIGNAL/ICE) direlai N kali ke penerima.
 *
 * Uji ini mengunci kontrak klaim: tepat satu worker menang per frame, klaim
 * diperpanjang oleh pemiliknya, pemilik yang mati bisa diambil alih (heartbeat),
 * klaim dilepas saat disconnect, dan Redis yang error tidak menelan frame.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  claimUpstreamFrame,
  releaseUpstreamOwner,
  startUpstreamLiveness,
  stopUpstreamLiveness,
  upstreamOwnerKey,
  UPSTREAM_OWNER_TTL_MS,
  type OwnershipRedis,
} from '../src/network/upstreamOwnership.js';
import { clearAtRestSecretCacheForTests } from '../src/utils/atRestSecrets.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(path.join(here, p), 'utf8');

process.env.NYX_AT_REST_PEPPER = 'p-upstream-owner';
clearAtRestSecretCacheForTests();

const ALIVE_PREFIX = 'upstream_worker:';

interface OwnerEntry {
  owner: string;
  expiresAt: number;
}

/** Fake Redis: meniru semantik EVAL klaim/lepas + PX, dengan jam manual. */
function fakeRedis() {
  const owners = new Map<string, OwnerEntry>();
  const alive = new Map<string, number>();
  const state = { now: 1_000_000, fail: false };

  const redis = {
    eval: async (script: string, options: { keys: string[]; arguments: string[] }) => {
      if (state.fail) throw new Error('redis down');
      const [key] = options.keys;
      const [workerId, ttl, alivePrefix, heartbeatTtl] = options.arguments;

      if (script.includes("redis.call('DEL'")) {
        const current = owners.get(key);
        if (current && current.expiresAt > state.now && current.owner === workerId) {
          owners.delete(key);
          return 1;
        }
        return 0;
      }

      const current = owners.get(key);
      if (current && current.expiresAt > state.now && current.owner !== workerId) {
        const beat = alive.get(`${alivePrefix}${current.owner}`);
        if (beat !== undefined && beat > state.now) return 0;
      }
      owners.set(key, { owner: workerId, expiresAt: state.now + Number(ttl) });
      // Skrip klaim menulis heartbeat pemenang secara atomik.
      alive.set(`${alivePrefix}${workerId}`, state.now + Number(heartbeatTtl));
      return 1;
    },
    set: async (key: string, _value: string, options: { PX: number }) => {
      if (state.fail) throw new Error('redis down');
      alive.set(key, state.now + options.PX);
      return 'OK';
    },
    del: async (key: string) => (alive.delete(key) ? 1 : 0),
  };

  return { redis: redis as unknown as OwnershipRedis, state, alive, owners };
}

test('klaim frame: dua worker tidak bisa sama-sama menang', async () => {
  const { redis } = fakeRedis();
  const results = await Promise.all([
    claimUpstreamFrame(redis, 'device-1', 'worker-a'),
    claimUpstreamFrame(redis, 'device-1', 'worker-b'),
    claimUpstreamFrame(redis, 'device-1', 'worker-c'),
  ]);
  assert.equal(results.filter(Boolean).length, 1, 'tepat satu worker memproses frame');
});

test('klaim frame: pemilik memperpanjang klaimnya tanpa ditolak', async () => {
  const { redis } = fakeRedis();
  assert.equal(await claimUpstreamFrame(redis, 'device-1', 'worker-a'), true);
  assert.equal(await claimUpstreamFrame(redis, 'device-1', 'worker-a'), true);
  assert.equal(await claimUpstreamFrame(redis, 'device-1', 'worker-a'), true);
});

test('klaim frame: pemilik hidup menolak worker lain, pemilik mati bisa diambil alih', async () => {
  const { redis, state, alive } = fakeRedis();
  assert.equal(await claimUpstreamFrame(redis, 'device-1', 'worker-a'), true);

  // Heartbeat pemilik masih hidup → worker lain harus melewati frame.
  alive.set(`${ALIVE_PREFIX}worker-a`, state.now + 6_000);
  assert.equal(await claimUpstreamFrame(redis, 'device-1', 'worker-b'), false);

  // Pemilik crash: heartbeat-nya hilang → klaim boleh diambil alih seketika,
  // bukan menunggu TTL klaim 30 dtk (pesan tidak hilang selama itu).
  alive.delete(`${ALIVE_PREFIX}worker-a`);
  assert.equal(await claimUpstreamFrame(redis, 'device-1', 'worker-b'), true);
  assert.equal(await claimUpstreamFrame(redis, 'device-1', 'worker-a'), false);
});

test('klaim frame: perangkat berbeda tidak saling mengunci', async () => {
  const { redis } = fakeRedis();
  assert.equal(await claimUpstreamFrame(redis, 'device-1', 'worker-a'), true);
  assert.equal(await claimUpstreamFrame(redis, 'device-2', 'worker-b'), true);
});

test('lepas klaim: hanya pemiliknya yang boleh melepas', async () => {
  const { redis } = fakeRedis();
  await claimUpstreamFrame(redis, 'device-1', 'worker-a');

  await releaseUpstreamOwner(redis, 'device-1', 'worker-b');
  assert.equal(await claimUpstreamFrame(redis, 'device-1', 'worker-b'), false, 'worker lain tidak bisa merebut');

  await releaseUpstreamOwner(redis, 'device-1', 'worker-a');
  assert.equal(await claimUpstreamFrame(redis, 'device-1', 'worker-b'), true, 'setelah dilepas, siapa pun boleh mengambil');
});

test('klaim frame: Redis error → fail-open (frame tetap diproses)', async () => {
  const { redis, state } = fakeRedis();
  state.fail = true;
  assert.equal(await claimUpstreamFrame(redis, 'device-1', 'worker-a'), true);
  // Lepas klaim juga tidak boleh melempar.
  await releaseUpstreamOwner(redis, 'device-1', 'worker-a');
});

test('key klaim tidak memuat deviceId mentah', () => {
  const key = upstreamOwnerKey('device-abcdef');
  assert.ok(key.startsWith('upstream_owner:'));
  assert.equal(key.includes('device-abcdef'), false, 'dump Redis tidak boleh memetakan perangkat');
  assert.equal(key.split(':')[1].length, 64, 'sufiks = tag HMAC');
});

test('heartbeat worker: ditulis dengan TTL dan dihapus saat shutdown', async () => {
  const { redis, alive } = fakeRedis();
  startUpstreamLiveness(redis, 'worker-a');
  assert.ok(alive.has(`${ALIVE_PREFIX}worker-a`), 'liveness ditulis saat start');

  await stopUpstreamLiveness(redis, 'worker-a');
  assert.equal(alive.has(`${ALIVE_PREFIX}worker-a`), false, 'shutdown melepas liveness seketika');
});

test('wiring: redisBridge mengklaim frame sebelum handler, melepasnya saat DISCONNECT', () => {
  const bridge = read('../src/network/redisBridge.ts');

  const claim = bridge.indexOf('claimUpstreamFrame(redisClient');
  const handle = bridge.indexOf('handleUpstreamMessage(data.user_id');
  assert.ok(claim > 0, 'redisBridge harus mengklaim frame per perangkat');
  assert.ok(handle > claim, 'klaim harus SEBELUM kerja DB di handler');

  assert.match(bridge, /startUpstreamLiveness\(redisClient\)/, 'heartbeat worker harus aktif sebelum subscribe');
  assert.match(bridge, /handleDisconnect\(userId, deviceId\)/, 'DISCONNECT harus membawa deviceId');
  assert.match(bridge, /releaseUpstreamOwner\(redisClient, deviceId\)/, 'klaim dilepas saat DISCONNECT');
  assert.match(bridge, /result: 'skipped'/, 'frame yang dilewati worker lain harus terlihat di metrik');

  const index = read('../src/index.ts');
  assert.match(index, /stopUpstreamLiveness\(redisClient\)/, 'graceful shutdown melepas liveness');

  // pm2 tetap boleh multi-worker: pengaman fan-out ada di klaim, bukan di jumlah proses.
  const deploy = read('../../.github/workflows/deploy.yml');
  assert.match(deploy, /pm2 start/, 'deploy menjalankan API lewat pm2');
  assert.match(deploy, /-i max/, 'API tetap multi-worker; fan-out dicegah klaim frame, bukan jumlah proses');
});

test('TTL klaim + heartbeat: heartbeat jauh lebih pendek dari TTL klaim', () => {
  assert.equal(UPSTREAM_OWNER_TTL_MS, 30_000);
  const source = read('../src/network/upstreamOwnership.ts');
  assert.match(source, /WORKER_ALIVE_TTL_MS = 6_000/, 'heartbeat 6 dtk membatasi jendela frame tertahan saat crash');
});
