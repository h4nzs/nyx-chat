// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  KtQueryError,
  fetchKtDistinguished,
  fetchKtHead,
  fetchKtMonitor,
  fetchKtProof,
  fetchKtPublicConfig,
  ktQueryConfigured,
  parseFramedBytes,
} from '../src/utils/ktQuery.js';
import { renderMetricsText, resetMetricsForTests } from '../src/utils/metrics.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const routerSource = readFileSync(path.join(here, '../src/routes/ktQuery.ts'), 'utf8');
const appSource = readFileSync(path.join(here, '../src/app.ts'), 'utf8');

interface FakeAdapter {
  url: string;
  requests: Array<{ method: string; url: string; body: string }>;
  close: () => Promise<void>;
}

async function startFakeAdapter(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void
): Promise<FakeAdapter> {
  const requests: FakeAdapter['requests'] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method ?? '', url: req.url ?? '', body });
      handler(req, res, body);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('mock server address unknown');

  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function frame(...payloads: Uint8Array[]): Buffer {
  const parts: Buffer[] = [];
  for (const payload of payloads) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(payload.byteLength, 0);
    parts.push(length, Buffer.from(payload));
  }
  return Buffer.concat(parts);
}

const withAdapter = async (
  t: { after: (fn: () => Promise<void> | void) => void },
  handler: Parameters<typeof startFakeAdapter>[0]
) => {
  const adapter = await startFakeAdapter(handler);
  process.env.KT_QUERY_URL = adapter.url;
  t.after(async () => {
    delete process.env.KT_QUERY_URL;
    await adapter.close();
  });
  return adapter;
};

test('ktQuery: framing is opened as-is and unchanged', async (t) => {
  const treeHead = new Uint8Array([0x0a, 0x02, 0x08, 0x2a]);
  const condensed = new Uint8Array([0x0a, 0x01, 0xff]);
  await withAdapter(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(frame(treeHead, condensed));
  });

  const proof = await fetchKtProof({ hash: 'A'.repeat(43) });
  assert.deepEqual([...proof.fullTreeHead], [...treeHead]);
  assert.deepEqual([...proof.condensed], [...condensed]);
});

test('ktQuery: requests include hash/anchor, distinguished uses its own path', async (t) => {
  const adapter = await withAdapter(t, (_req, res) => {
    res.writeHead(200);
    res.end(frame(new Uint8Array([0x01]), new Uint8Array([0x02])));
  });

  await fetchKtProof({ hash: 'A'.repeat(43), last: 64 });
  await fetchKtDistinguished({ distinguished: 7 });

  assert.equal(adapter.requests[0]!.url, `/search?hash=${'A'.repeat(43)}&last=64`);
  assert.equal(adapter.requests[1]!.url, '/distinguished?distinguished=7');
});

test('ktQuery: each failure class has its own code (no "silent failure")', async (t) => {
  let status = 404;
  await withAdapter(t, (_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end('{"error":"NOT_FOUND"}');
  });

  await assert.rejects(
    () => fetchKtProof({ hash: 'A'.repeat(43) }),
    (error: unknown) => error instanceof KtQueryError && error.code === 'NOT_FOUND'
  );

  status = 400;
  await assert.rejects(
    () => fetchKtProof({ hash: 'A'.repeat(43) }),
    (error: unknown) => error instanceof KtQueryError && error.code === 'INVALID_ARGUMENT'
  );

  status = 500;
  await assert.rejects(
    () => fetchKtProof({ hash: 'A'.repeat(43) }),
    (error: unknown) => error instanceof KtQueryError && error.code === 'UNAVAILABLE'
  );
});

test('ktQuery: no KT_QUERY_URL → DISABLED, not silent TOFU', async () => {
  delete process.env.KT_QUERY_URL;
  assert.equal(ktQueryConfigured(), false);
  await assert.rejects(
    () => fetchKtProof({ hash: 'A'.repeat(43) }),
    (error: unknown) => error instanceof KtQueryError && error.code === 'DISABLED'
  );
});

test('ktQuery: service down is distinguished from "not in the log"', async (t) => {
  const adapter = await startFakeAdapter((_req, res) => res.end());
  const url = adapter.url;
  await adapter.close();
  process.env.KT_QUERY_URL = url;
  t.after(() => {
    delete process.env.KT_QUERY_URL;
  });

  await assert.rejects(
    () => fetchKtProof({ hash: 'A'.repeat(43) }),
    (error: unknown) => error instanceof KtQueryError && error.code === 'UNAVAILABLE'
  );
});

test('ktQuery: broken framing rejected, not half-forwarded', () => {
  assert.throws(() => parseFramedBytes(new Uint8Array([0x00, 0x00, 0x00])), KtQueryError);
  assert.throws(
    () => parseFramedBytes(new Uint8Array([0x00, 0x00, 0x00, 0x10, 0x01])),
    (error: unknown) => error instanceof KtQueryError && error.code === 'MALFORMED_RESPONSE'
  );
  assert.equal(parseFramedBytes(new Uint8Array(0)).length, 0);
});

test('ktQuery: odd frame count (not 2) rejected', async (t) => {
  await withAdapter(t, (_req, res) => {
    res.writeHead(200);
    res.end(frame(new Uint8Array([0x01])));
  });
  await assert.rejects(
    () => fetchKtProof({ hash: 'A'.repeat(43) }),
    (error: unknown) => error instanceof KtQueryError && error.code === 'MALFORMED_RESPONSE'
  );
});

test('ktQuery: monitor sends a binary body and returns the response as-is', async (t) => {
  const requestBytes = new Uint8Array([0x0a, 0x02, 0x08, 0x01]);
  const responseBytes = new Uint8Array([0x0a, 0x03, 0x08, 0x02, 0x01]);
  const adapter = await withAdapter(t, (_req, res) => {
    res.writeHead(200);
    res.end(Buffer.from(responseBytes));
  });

  const result = await fetchKtMonitor(requestBytes);
  assert.deepEqual([...result], [...responseBytes]);
  assert.equal(adapter.requests[0]!.method, 'POST');
  assert.equal(adapter.requests[0]!.url, '/monitor');
  assert.deepEqual([...Buffer.from(adapter.requests[0]!.body, 'latin1')], [...requestBytes]);
});

test('ktQuery: empty monitor rejected (not used as evidence)', async (t) => {
  await withAdapter(t, (_req, res) => {
    res.writeHead(200);
    res.end(Buffer.alloc(0));
  });
  await assert.rejects(
    () => fetchKtMonitor(new Uint8Array([0x0a, 0x00])),
    (error: unknown) => error instanceof KtQueryError && error.code === 'MALFORMED_RESPONSE'
  );
});

test('ktQuery: public config read as JSON; non-JSON rejected', async (t) => {
  let body = JSON.stringify({ mode: 1, signatureKey: '00'.repeat(32), vrfKey: '11'.repeat(32) });
  await withAdapter(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(body);
  });

  const config = await fetchKtPublicConfig();
  assert.equal(config.mode, 1);
  assert.equal(config.signatureKey, '00'.repeat(32));

  body = 'not json';
  await assert.rejects(
    () => fetchKtPublicConfig(),
    (error: unknown) => error instanceof KtQueryError && error.code === 'MALFORMED_RESPONSE'
  );
});

test('ktQuery: head gossip is validated (number + 32-byte hex root), not trusted as-is', async (t) => {
  let body = JSON.stringify({ treeSize: 12, timestamp: 1_760_000_000_000, root: 'ab'.repeat(32) });
  await withAdapter(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(body);
  });

  const head = await fetchKtHead();
  assert.equal(head.treeSize, 12);
  assert.equal(head.root, 'ab'.repeat(32));

  for (const bad of [
    { treeSize: 0, timestamp: 1, root: 'ab'.repeat(32) },
    { treeSize: 1.5, timestamp: 1, root: 'ab'.repeat(32) },
    { treeSize: 5, timestamp: 1, root: 'ab'.repeat(31) },
    { treeSize: 5, timestamp: 1, root: 'ZZ'.repeat(32) },
    { treeSize: 5, timestamp: 1 },
  ]) {
    body = JSON.stringify(bad);
    await assert.rejects(
      () => fetchKtHead(),
      (error: unknown) => error instanceof KtQueryError && error.code === 'MALFORMED_RESPONSE'
    );
  }
});

test('ktQuery: results are counted in metrics, including when disabled', async (t) => {
  resetMetricsForTests();
  await withAdapter(t, (_req, res) => {
    res.writeHead(200);
    res.end(frame(new Uint8Array([0x01]), new Uint8Array([0x02])));
  });
  await fetchKtProof({ hash: 'A'.repeat(43) });

  delete process.env.KT_QUERY_URL;
  await assert.rejects(() => fetchKtProof({ hash: 'A'.repeat(43) }));

  const text = renderMetricsText();
  assert.match(text, /nyx_kt_queries_total\{result="ok"\} 1/);
  assert.match(text, /nyx_kt_queries_total\{result="disabled"\} 1/);
});

test('ktQuery: the proxy binds auth + limiter and maps visible error codes', () => {
  assert.match(
    routerSource,
    /router\.post\('\/search', ktProofLimiter, async/,
    'POST search must be anonymous and use a dedicated limiter'
  );
  assert.doesNotMatch(
    routerSource,
    /router\.post\('\/search',[^\n]*requireAuth/,
    'POST search must not require auth (revert N7-01)'
  );
  assert.match(routerSource, /requireAuth/, 'other KT routes stay authenticated');
  assert.match(routerSource, /generalLimiter/, 'KT endpoint is rate limited');
  assert.match(routerSource, /ktProofLimiter/, 'search uses a separate limiter');
  assert.match(routerSource, /KT_QUERY_DISABLED/, 'no KT_QUERY_URL = visible 503');
  assert.match(routerSource, /KT_NOT_FOUND/, 'not in the log = 404 separate from service failure');
  assert.match(routerSource, /KT_UNAVAILABLE/, 'service failure = visible error');
  assert.doesNotMatch(
    routerSource,
    /protobufjs|google-protobuf|@bufbuild\/protobuf/,
    'the server must not parse proofs with a protobuf parser'
  );
});

test('ktQuery: the router is mounted BEFORE the more general keys router', () => {
  const ktMount = appSource.indexOf('app.use("/api/keys/kt", ktQueryRouter)');
  const keysMount = appSource.indexOf('app.use("/api/keys", keysRouter)');
  assert.ok(ktMount > 0, 'KT router registered in app.ts');
  assert.ok(keysMount > 0, 'keys router registered in app.ts');
  assert.ok(
    ktMount < keysMount,
    'the KT router must come first: otherwise `/api/keys/kt/...` is checked by the keys router first'
  );
});
