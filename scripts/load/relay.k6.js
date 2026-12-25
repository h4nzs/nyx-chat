// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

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
 *   NYX_MAILBOX_TAGS='[{"tag":"...","credential":"...","grantToken":"..."}]' \
 *   NYX_LOAD_RUN=<run id> k6 run scripts/load/relay.k6.js
 *
 * `server/scripts/load-test-user.ts --exports` prints the tag pool, credentials,
 * grants and one-use Privacy Pass proofs. Each VU spreads over the tag pool so the
 * per-handle post/pull limits do not become the measured gate.
 *
 * Notes:
 *   - The WebTransport/WSS path (binary opcodes) is NOT tested here: k6 has no
 *     WebTransport. What is measured is the REST relay path (`POST /api/mailbox/post`
 *     and `POST /api/mailbox/pull`) — the fallback path that also carries
 *     server-side relaying (delivery, tags, seq).
 *   - `NYX_ITER_SLEEP_SECONDS` (default 25) is the pause between iterations per VU.
 *     500 VUs without a pause is thousands of req/s, not the target load (~20 msg/s
 *     aggregate) — its p95 would then measure something else than the gate.
 */

import http from 'k6/http'
import { check, fail, sleep } from 'k6'
import { Trend, Rate } from 'k6/metrics'
import crypto from 'k6/crypto'
import encoding from 'k6/encoding'

const relaySend = new Trend('nyx_relay_send_duration', true)
const relayFetch = new Trend('nyx_relay_fetch_duration', true)
const relayErrors = new Rate('nyx_relay_errors')

const MAX_VUS = Number(__ENV.NYX_MAX_VUS || 500)
const SMOKE = __ENV.NYX_SMOKE === '1' || __ENV.NYX_RUN === 'smoke'
const RUN_MODE = SMOKE ? 'smoke' : 'full'
const RUN_ID = __ENV.NYX_LOAD_RUN || 'local'

const MAILBOX_TAG_RE = /^[A-Za-z0-9_-]{43}$/
const MAILBOX_EPOCH_MS = 24 * 60 * 60 * 1000
const BUCKET_MS = 15 * 60 * 1000
const SEALED_HEADER_BYTES = 50
const XWING_CT_BYTES = 1120
const PQ_SEAL_V2_BYTES = 4 + XWING_CT_BYTES + 24 + 16
const KIND_MESSAGE = 1

/**
 * Load stages. `NYX_SMOKE=1` uses a small profile (harness validation: the proof
 * and credentials really travel, 201 + 200) so the full 500-VU drill only runs once
 * the harness is proven. `NYX_MAX_VUS` lowers the VU peak without changing the stage
 * shape (e.g. a local 4-core machine).
 */
const stages = SMOKE
  ? [
      { duration: '5s', target: 5 },
      { duration: '15s', target: 5 },
      { duration: '5s', target: 0 }
    ]
  : [
      { duration: '30s', target: Math.round(MAX_VUS * 0.2) }, // ramp
      { duration: '2m', target: MAX_VUS }, // target load
      { duration: '1m', target: MAX_VUS }, // hold
      { duration: '30s', target: 0 } // ramp down
    ]

export const options = {
  scenarios: {
    relay: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages,
      exec: 'relayOps'
    }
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
          nyx_relay_fetch_duration: ['p(95)<1000']
        }
      : {
          nyx_relay_send_duration: ['p(95)<200'],
          nyx_relay_fetch_duration: ['p(95)<200']
        }),
    http_req_failed: ['rate<0.01'],
    nyx_relay_errors: ['rate<0.01']
  }
}

const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:4000'

export function setup() {
  const raw = __ENV.NYX_MAILBOX_TAGS || ''
  if (!raw) fail('Set NYX_MAILBOX_TAGS (server/scripts/load-test-user.ts --exports).')
  let tags
  try {
    tags = JSON.parse(raw)
  } catch {
    fail('NYX_MAILBOX_TAGS must be a JSON array.')
  }
  if (!Array.isArray(tags) || tags.length === 0) {
    fail('NYX_MAILBOX_TAGS must contain at least one tag.')
  }
  for (const entry of tags) {
    if (
      !entry ||
      !MAILBOX_TAG_RE.test(entry.tag) ||
      !MAILBOX_TAG_RE.test(entry.credential) ||
      !MAILBOX_TAG_RE.test(entry.grantToken)
    ) {
      fail('Each NYX_MAILBOX_TAGS entry needs 43-char tag, credential and grantToken.')
    }
  }
  return { tags }
}

// Sealed-sender v2 outer header with a minimal PQ seal v2 body; the server checks
// only the outer format and bucket, so load traffic does not need real encryption.
function buildSealedPayload(tag, bucket) {
  const handle = new Uint8Array(encoding.b64decode(tag, 'rawurl'))
  const bytes = new Uint8Array(SEALED_HEADER_BYTES + PQ_SEAL_V2_BYTES)
  bytes[0] = 0x4e
  bytes[1] = 0x59
  bytes[2] = 0x53
  bytes[3] = 0x31
  bytes[4] = 1
  bytes[5] = KIND_MESSAGE
  bytes.set(handle, 6)
  const hi = Math.floor(bucket / 0x100000000)
  const lo = bucket >>> 0
  bytes[38] = (hi >>> 24) & 0xff
  bytes[39] = (hi >>> 16) & 0xff
  bytes[40] = (hi >>> 8) & 0xff
  bytes[41] = hi & 0xff
  bytes[42] = (lo >>> 24) & 0xff
  bytes[43] = (lo >>> 16) & 0xff
  bytes[44] = (lo >>> 8) & 0xff
  bytes[45] = lo & 0xff
  bytes[46] = (PQ_SEAL_V2_BYTES >>> 24) & 0xff
  bytes[47] = (PQ_SEAL_V2_BYTES >>> 16) & 0xff
  bytes[48] = (PQ_SEAL_V2_BYTES >>> 8) & 0xff
  bytes[49] = PQ_SEAL_V2_BYTES & 0xff
  bytes[50] = 0x4e
  bytes[51] = 0x59
  bytes[52] = 0x53
  bytes[53] = 0x32
  return encoding.b64encode(bytes.buffer, 'rawurl')
}

const ITER_SLEEP_SECONDS = Number(__ENV.NYX_ITER_SLEEP_SECONDS || 25)

export function relayOps(data) {
  const now = Date.now()
  const slot = data.tags[(__VU - 1 + __ITER * 13) % data.tags.length]
  const ppEpoch = Math.floor(now / MAILBOX_EPOCH_MS)
  // The matching issued proof is seeded by load-test-user for this run/VU/iteration.
  const ppProof = crypto.sha256(
    `nyx-load-pp-v1:${RUN_ID}:${RUN_MODE}:${slot.tag}:${__VU}:${__ITER}`,
    'base64rawurl'
  )
  const headers = { 'Content-Type': 'application/json' }

  const sendBody = JSON.stringify({
    items: [
      {
        recipientTag: slot.tag,
        kind: 'MESSAGE',
        payload: buildSealedPayload(slot.tag, Math.floor(now / BUCKET_MS))
      }
    ],
    ppProof,
    ppTag: slot.tag,
    ppEpoch
  })
  const sendRes = http.post(`${BASE_URL}/api/mailbox/post`, sendBody, {
    headers,
    tags: { kind: 'relay' }
  })
  relaySend.add(sendRes.timings.duration)
  // 4xx counts as an error: 401/403 means the proof or credentials did not travel,
  // which is not a valid relay measurement.
  relayErrors.add(sendRes.status >= 400)
  check(sendRes, { 'send 201': (r) => r.status === 201 })

  const fetchBody = JSON.stringify({
    tags: [slot.tag],
    credentials: [{ tag: slot.tag, credential: slot.credential, grantToken: slot.grantToken }],
    limit: 50
  })
  const fetchRes = http.post(`${BASE_URL}/api/mailbox/pull`, fetchBody, {
    headers,
    tags: { kind: 'relay' }
  })
  relayFetch.add(fetchRes.timings.duration)
  relayErrors.add(fetchRes.status >= 400)
  check(fetchRes, { 'fetch 200': (r) => r.status === 200 })

  if (ITER_SLEEP_SECONDS > 0) sleep(ITER_SLEEP_SECONDS)
}
