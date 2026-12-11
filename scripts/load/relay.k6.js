// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/27 §27.7 + docs/30 WS-G] Load test jalur relay (REST fallback).
 *
 * Target acceptance (docs/30 §30.15, milestone M1):
 *   - 500 user konkuren, ~20 pesan/s agregat
 *   - p95 < 200 ms untuk operasi relay (kirim + ambil pesan)
 *   - error rate < 1%
 *
 * Cara pakai (butuh server + Postgres + Redis hidup; JANGAN ke arah produksi
 * tanpa izin — skrip ini MENULIS pesan ke DB):
 *
 *   BASE_URL=http://127.0.0.1:4000 \
 *   NYX_CONVERSATION_ID=<uuid> \
 *   NYX_CONVERSATION_TOKENS='["<43-char base64url>", ...]' NYX_TOKEN_EPOCH=0 \
 *   k6 run scripts/load/relay.k6.js
 *
 * [docs/44 H] Send/fetch are token-only: no login, cookie, CSRF or account is
 * used. `scripts/load-test-user.ts --exports` prints a token pool; VUs spread
 * over it so the 120/min per-token limiter does not become the measured gate.
 *
 * Catatan penting:
 *   - Jalur WebTransport/WSS (opcode biner) TIDAK diuji di sini: k6 tidak
 *     punya WebTransport. Yang diukur adalah jalur REST relay (`POST /api/messages`
 *     dan `GET /api/messages/:conversationId`) — jalur fallback yang juga
 *     menanggung relay server-side (delivery, token, seq). Pengukuran WT perlu
 *     harness browser (lihat docs/11).
 *   - Token percakapan disiapkan oleh `load-test-user.ts --exports`; skrip ini
 *     menandatangani setiap request (method, path, body hash, timestamp). Tidak
 *     ada login/CSRF/cookie, jadi pengukuran tidak menyentuh jalur akun.
 *   - `NYX_ITER_SLEEP_SECONDS` (default 25): jeda antar iterasi per VU. 500 VU
 *     tanpa jeda ≈ ribuan req/s, bukan beban target (≈20 pesan/s agregat) —
 *     p95-nya lalu mengukur hal yang berbeda dari gate docs/30 §30.15.
 */

import http from 'k6/http';
import { check, fail, sleep } from 'k6';
import { Trend, Rate } from 'k6/metrics';
import crypto from 'k6/crypto';

const relaySend = new Trend('nyx_relay_send_duration', true);
const relayFetch = new Trend('nyx_relay_fetch_duration', true);
const relayErrors = new Rate('nyx_relay_errors');

/**
 * Tahapan beban. `NYX_SMOKE=1` memakai profil kecil (validasi harness: sesi
 * benar-benar terbawa, 201 + 200) supaya drill penuh 500 VU hanya dijalankan
 * setelah harness-nya terbukti. `NYX_MAX_VUS` menurunkan puncak VU tanpa
 * mengubah bentuk tahapan (mis. mesin lokal 4 core).
 */
const MAX_VUS = Number(__ENV.NYX_MAX_VUS || 500);
const SMOKE = __ENV.NYX_SMOKE === '1';

const stages = SMOKE
  ? [
      { duration: '5s', target: 5 },
      { duration: '15s', target: 5 },
      { duration: '5s', target: 0 },
    ]
  : [
      { duration: '30s', target: Math.round(MAX_VUS * 0.2) }, // ramp
      { duration: '2m', target: MAX_VUS },                    // beban target
      { duration: '1m', target: MAX_VUS },                    // tahan
      { duration: '30s', target: 0 },                         // turun
    ];

export const options = {
  scenarios: {
    relay: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages,
      exec: 'relayOps',
    },
  },
  thresholds: {
    // Gate M1: latency relay dan error rate.
    // Latency HANYA digerbang pada profil beban penuh. SMOKE = 5 VU / ~200
    // sampel dan pasti mengandung cold start (compile Prisma, JIT, Redis
    // warm): belasan outlier pertama sudah menggeser p95 ke 285 ms padahal
    // median 6 ms (nightly run 43005964808, 0 error, semua 201/200). Untuk
    // SMOKE batasnya longgar — fungsinya membuktikan sesi terbawa, bukan
    // mengukur performa. Error rate tetap digerbang di kedua profil.
    ...(SMOKE
      ? {
          nyx_relay_send_duration: ['p(95)<1000'],
          nyx_relay_fetch_duration: ['p(95)<1000'],
        }
      : {
          nyx_relay_send_duration: ['p(95)<200'],
          nyx_relay_fetch_duration: ['p(95)<200'],
        }),
    'http_req_failed': ['rate<0.01'],
    nyx_relay_errors: ['rate<0.01'],
  },
};

const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:4000';
const CONVERSATION_ID = __ENV.NYX_CONVERSATION_ID || '';
const CONVERSATION_TOKEN = __ENV.NYX_CONVERSATION_TOKEN || '';
const CONVERSATION_TOKENS_RAW = __ENV.NYX_CONVERSATION_TOKENS || '';
const TOKEN_EPOCH = __ENV.NYX_TOKEN_EPOCH || '0';

export function setup() {
  if (!CONVERSATION_ID) {
    fail('Set NYX_CONVERSATION_ID (load-test-user.ts --exports).');
  }
  let tokens = [];
  if (CONVERSATION_TOKENS_RAW) {
    try {
      const parsed = JSON.parse(CONVERSATION_TOKENS_RAW);
      if (!Array.isArray(parsed)) throw new Error('not an array');
      tokens = parsed.filter((token) => typeof token === 'string');
    } catch {
      fail('NYX_CONVERSATION_TOKENS must be a JSON array of tokens.');
    }
  } else if (CONVERSATION_TOKEN) {
    tokens = [CONVERSATION_TOKEN];
  }
  if (tokens.length === 0) {
    fail('Set NYX_CONVERSATION_TOKENS (load-test-user.ts --exports).');
  }
  if (tokens.some((token) => !/^[A-Za-z0-9_-]{43}$/.test(token))) {
    fail('Every conversation token must be a 43-char base64url value.');
  }
  return {
    conversationId: CONVERSATION_ID,
    tokens,
    epoch: TOKEN_EPOCH,
  };
}

/** [docs/44 H] METHOD ‖ path ‖ sha256hex(body) ‖ timestamp. */
function conversationHeaders(token, epoch, method, path, body) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const digest = crypto.sha256(body || '', 'hex');
  const proof = crypto.hmac(
    'sha256',
    token,
    [method, path, digest, timestamp].join('\n'),
    'base64rawurl',
  );
  return {
    'Content-Type': 'application/json',
    'X-Nyx-Conversation-Token': token,
    'X-Nyx-Token-Epoch': epoch,
    'X-Nyx-Token-Time': timestamp,
    'X-Nyx-Token-Proof': proof,
  };
}

const ITER_SLEEP_SECONDS = Number(__ENV.NYX_ITER_SLEEP_SECONDS || 25);

export function relayOps(data) {
  const token = data.tokens[(__VU - 1) % data.tokens.length];
  const sendBody = JSON.stringify({
    conversationId: data.conversationId,
    content: `k6-${__VU}-${__ITER}`, // placeholder ciphertext (server opaque)
    tempId: `k6-${__VU}-${__ITER}`,
  });
  const headers = conversationHeaders(token, data.epoch, 'POST', '/api/messages', sendBody);

  // 1. Relay kirim (payload adalah ciphertext; server tidak bisa membacanya).
  const sendRes = http.post(
    `${BASE_URL}/api/messages`,
    sendBody,
    { headers, tags: { kind: 'relay' } }
  );
  relaySend.add(sendRes.timings.duration);
  // 4xx ikut dihitung error: 401/403 berarti sesi tidak terbawa, dan itu bukan
  // hasil pengukuran relay yang sah.
  relayErrors.add(sendRes.status >= 400);
  check(sendRes, { 'send 201': (r) => r.status === 201 });

  // 2. Relay ambil halaman pesan (kursor seq).
  const fetchPath = `/api/messages/${data.conversationId}`;
  const fetchRes = http.get(`${BASE_URL}${fetchPath}?limit=50`, {
    headers: conversationHeaders(token, data.epoch, 'GET', fetchPath, ''),
    tags: { kind: 'relay' },
  });
  relayFetch.add(fetchRes.timings.duration);
  relayErrors.add(fetchRes.status >= 400);
  check(fetchRes, { 'fetch 200': (r) => r.status === 200 });

  if (ITER_SLEEP_SECONDS > 0) sleep(ITER_SLEEP_SECONDS);
}
