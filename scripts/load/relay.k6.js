// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * Relay path load test (REST fallback).
 *
 * Acceptance target (milestone M1):
 *   - 500 concurrent users, ~20 messages/s aggregate
 *   - p95 < 200 ms for relay operations (send + fetch)
 *   - error rate < 1%
 *
 * Usage (needs a live server + Postgres + Redis; NEVER point it at production
 * without permission — this script WRITES messages to the DB):
 *
 *   BASE_URL=http://127.0.0.1:4000 \
 *   NYX_CONVERSATION_ID=<uuid> \
 *   NYX_CONVERSATION_TOKENS='["<43-char base64url>", ...]' NYX_TOKEN_EPOCH=0 \
 *   k6 run scripts/load/relay.k6.js
 *
 * Send/fetch are token-only: no login, cookie, CSRF or account is used.
 * `scripts/load-test-user.ts --exports` prints a token pool; VUs spread over it so the
 * 120/min per-token limiter does not become the measured gate.
 *
 * Notes:
 *   - The WebTransport/WSS path (binary opcodes) is NOT tested here: k6 has no
 *     WebTransport. What is measured is the REST relay path (`POST /api/messages` and
 *     `GET /api/messages/:conversationId`) — the fallback path that also carries
 *     server-side relaying (delivery, tokens, seq). Measuring WT needs a browser
 *     harness.
 *   - `NYX_ITER_SLEEP_SECONDS` (default 25) is the pause between iterations per VU.
 *     500 VUs without a pause is thousands of req/s, not the target load (~20 msg/s
 *     aggregate) — its p95 would then measure something else than the gate.
 */

import http from 'k6/http';
import { check, fail, sleep } from 'k6';
import { Trend, Rate } from 'k6/metrics';
import crypto from 'k6/crypto';

const relaySend = new Trend('nyx_relay_send_duration', true);
const relayFetch = new Trend('nyx_relay_fetch_duration', true);
const relayErrors = new Rate('nyx_relay_errors');

/**
 * Load stages. `NYX_SMOKE=1` uses a small profile (harness validation: the session
 * really travels, 201 + 200) so the full 500-VU drill only runs once the harness is
 * proven. `NYX_MAX_VUS` lowers the VU peak without changing the stage shape (e.g. a
 * local 4-core machine).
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
    // Gate M1: relay latency and error rate. Latency is gated on the full load
    // profile only. SMOKE is 5 VU with about 200 samples and always includes cold
    // start (Prisma compile, JIT, Redis warm): a dozen first outliers moved p95 to
    // 285 ms while the median stayed 6 ms. SMOKE keeps a loose limit because its job
    // is to prove the session travels, not to measure performance. Error rate is
    // gated on both profiles.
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

/** METHOD ‖ path ‖ sha256hex(body) ‖ timestamp. */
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

  // 1. Relay send; the payload is ciphertext and the server cannot read it.
  const sendRes = http.post(
    `${BASE_URL}/api/messages`,
    sendBody,
    { headers, tags: { kind: 'relay' } }
  );
  relaySend.add(sendRes.timings.duration);
  // 4xx counts as an error: 401/403 means the session did not travel, which is not a
  // valid relay measurement.
  relayErrors.add(sendRes.status >= 400);
  check(sendRes, { 'send 201': (r) => r.status === 201 });

  // 2. Relay fetch a page of messages, cursor by seq.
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
