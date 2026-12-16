#!/usr/bin/env node
// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
// Measure the extra round trip that OHTTP adds, against a running stack.
//
// The "OHTTP by default" decision is gated on this measurement: the envelope adds
// one round trip (client -> relay -> gateway -> API -> gateway -> relay -> client)
// plus the client-side HPKE seal and open. The script sends the same allowlisted
// request twice, once inside the envelope and once directly, and prints the
// difference.
//
// The stack must be up (`bash scripts/sim/up.sh`, nginx on :8080). No account is
// needed: the measured routes answer 401 or 200 on both paths, so the request and
// its response still cross the whole relay -> gateway -> API path.
//
//   node scripts/measure-ohttp-latency.mjs
//   node scripts/measure-ohttp-latency.mjs --base http://localhost:8080 --iterations 30
//   node scripts/measure-ohttp-latency.mjs --self-test
//
// The numbers are a local baseline, not a production claim: the relay and the API
// share one host here, so the network leg is loopback.

import assert from 'node:assert/strict';
import {
  OHTTP_KEM_XWING,
  OHTTP_XWING_ACCEPT,
  decodeOhttpKeyConfigCollection,
  encapsulateOhttpRequest,
} from '../packages/shared/dist/index.js';

const CLIENT_VERSION = '3.0.0';
const encoder = new TextEncoder();

const TARGETS = [
  {
    name: 'GET prekey-bundle (inner 401)',
    method: 'GET',
    path: '/api/keys/prekey-bundle/00000000-0000-4000-8000-000000000000',
    headers: [],
    body: undefined,
    expectStatus: 401,
  },
  {
    name: 'POST groups/sync (inner 200)',
    method: 'POST',
    path: '/api/groups/sync',
    headers: [['content-type', 'application/json']],
    body: encoder.encode('{"tokens":[]}'),
    expectStatus: 200,
  },
];

/** Nearest-rank percentile (`p` in 1..100) of a non-empty sample. */
function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(Math.max(rank - 1, 0), sorted.length - 1)];
}

function summarise(values) {
  return {
    mean: values.reduce((total, value) => total + value, 0) / values.length,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
  };
}

function parseArgs(argv) {
  const options = { base: 'http://localhost:8080', iterations: 20, selfTest: false };
  for (let index = 0; index < argv.length; index += 1) {
    const [flag, inline] = argv[index].split('=');
    if (flag === '--self-test') options.selfTest = true;
    else if (flag === '--base') options.base = inline ?? argv[(index += 1)];
    else if (flag === '--iterations') options.iterations = Number(inline ?? argv[(index += 1)]);
    else throw new Error(`Unknown argument: ${argv[index]}`);
  }
  if (!Number.isInteger(options.iterations) || options.iterations < 1) {
    throw new Error('--iterations must be a positive integer');
  }
  return options;
}

function selfTest() {
  assert.equal(percentile([1, 2, 3, 4, 5], 50), 3);
  assert.equal(percentile([1, 2, 3, 4, 5], 95), 5);
  assert.equal(percentile([42], 95), 42);
  assert.equal(summarise([10, 20, 30]).mean, 20);
  assert.equal(summarise([10, 20, 30]).p50, 20);
  console.log('self-test ok');
}

async function loadKeyConfig(base) {
  const response = await fetch(new URL('/api/ohttp/config', base), {
    headers: { accept: OHTTP_XWING_ACCEPT, 'x-nyx-client-version': CLIENT_VERSION },
  });
  if (!response.ok) throw new Error(`OHTTP config: HTTP ${response.status}`);
  const configs = decodeOhttpKeyConfigCollection(new Uint8Array(await response.arrayBuffer()));
  // The shipped client asks for the hybrid suite; measuring P-256 would answer a
  // different question.
  const config = configs.find((candidate) => candidate.kemId === OHTTP_KEM_XWING);
  if (!config) throw new Error('OHTTP config has no X-Wing key');
  return config;
}

function targetHeaders(target) {
  return {
    'x-nyx-client-version': CLIENT_VERSION,
    ...Object.fromEntries(target.headers),
  };
}

async function directRoundTrip(base, target) {
  const started = performance.now();
  const response = await fetch(new URL(target.path, base), {
    method: target.method,
    headers: targetHeaders(target),
    body: target.body,
  });
  await response.arrayBuffer();
  return { total: performance.now() - started, status: response.status };
}

async function ohttpRoundTrip(base, config, target) {
  const url = new URL(target.path, base);
  const started = performance.now();
  const sealed = await encapsulateOhttpRequest(config, {
    method: target.method,
    scheme: url.protocol.replace(':', ''),
    authority: url.host,
    path: target.path,
    headers: [
      ['x-nyx-client-version', CLIENT_VERSION],
      ...target.headers,
    ],
    content: target.body ?? new Uint8Array(0),
  });
  const sealedAt = performance.now();
  const relayResponse = await fetch(new URL('/api/ohttp/relay', base), {
    method: 'POST',
    headers: { 'content-type': 'message/ohttp-req', 'x-nyx-client-version': CLIENT_VERSION },
    body: sealed.body,
  });
  const encrypted = new Uint8Array(await relayResponse.arrayBuffer());
  const relayDoneAt = performance.now();
  if (!relayResponse.ok) throw new Error(`OHTTP relay: HTTP ${relayResponse.status}`);
  const inner = await sealed.openResponse(encrypted);
  const openedAt = performance.now();
  return {
    seal: sealedAt - started,
    relay: relayDoneAt - sealedAt,
    open: openedAt - relayDoneAt,
    total: openedAt - started,
    status: inner.status,
  };
}

const round = (value) => Math.round(value * 10) / 10;

// The sim API container can restart mid-run (it exits on an unhandled Redis socket
// error) and nginx answers 502 while it is down. A retried sample is a full, clean
// round trip, so the timings stay comparable; the count is printed so a flaky run is
// visible.
let retriedSamples = 0;

function isTransient(error) {
  return /HTTP 50[234]\b/.test(String(error?.message ?? ''));
}

async function withRetries(run, attempts = 10) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= attempts || !isTransient(error)) throw error;
      retriedSamples += 1;
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
    }
  }
}

function report(target, direct, ohttp) {
  const directStats = summarise(direct.map((sample) => sample.total));
  const ohttpStats = summarise(ohttp.map((sample) => sample.total));
  const overhead = ohttpStats.mean - directStats.mean;
  const ratio = (ohttpStats.mean / directStats.mean - 1) * 100;
  const layers = {
    seal: summarise(ohttp.map((sample) => sample.seal)).mean,
    relay: summarise(ohttp.map((sample) => sample.relay)).mean,
    open: summarise(ohttp.map((sample) => sample.open)).mean,
  };

  console.log(`\n${target.name}`);
  console.log(`  direct  mean ${round(directStats.mean)} ms   p50 ${round(directStats.p50)} ms   p95 ${round(directStats.p95)} ms`);
  console.log(`  OHTTP   mean ${round(ohttpStats.mean)} ms   p50 ${round(ohttpStats.p50)} ms   p95 ${round(ohttpStats.p95)} ms   (+${round(overhead)} ms, +${round(ratio)}%)`);
  console.log(`  layers  seal ${round(layers.seal)} ms   relay ${round(layers.relay)} ms   open ${round(layers.open)} ms`);

  return { target: target.name, direct: directStats, ohttp: ohttpStats, overhead, layers };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.selfTest) {
    selfTest();
    return 0;
  }

  const base = options.base.replace(/\/$/, '');
  const config = await withRetries(() => loadKeyConfig(base));
  const results = [];
  let mismatched = 0;

  for (const target of TARGETS) {
    // Warm the connection pool and the module caches; the loop does not measure a
    // cold first request.
    for (let index = 0; index < 3; index += 1) {
      await withRetries(() => directRoundTrip(base, target));
      await withRetries(() => ohttpRoundTrip(base, config, target));
    }

    const direct = [];
    const ohttp = [];
    for (let index = 0; index < options.iterations; index += 1) {
      const directSample = await withRetries(() => directRoundTrip(base, target));
      const ohttpSample = await withRetries(() => ohttpRoundTrip(base, config, target));
      if (directSample.status !== target.expectStatus || ohttpSample.status !== target.expectStatus) {
        mismatched += 1;
        console.error(
          `unexpected status for ${target.name}: direct ${directSample.status}, OHTTP ${ohttpSample.status}, expected ${target.expectStatus}`,
        );
      }
      direct.push(directSample);
      ohttp.push(ohttpSample);
    }
    results.push(report(target, direct, ohttp));
  }

  const totalOverhead = results.reduce((total, result) => total + result.overhead, 0) / results.length;
  console.log(`\nmean added round trip: ${round(totalOverhead)} ms across ${results.length} target(s), ${options.iterations} iteration(s)`);
  if (retriedSamples > 0) {
    console.log(`retried ${retriedSamples} sample(s) after a transient upstream 5xx`);
  }
  return mismatched === 0 ? 0 : 1;
}

process.exit(await main());
