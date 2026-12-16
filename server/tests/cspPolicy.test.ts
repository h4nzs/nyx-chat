// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(path.join(here, p), 'utf8');

test("app.ts: script-src without 'unsafe-inline', wasm-unsafe-eval stays", () => {
  const src = read('../src/app.ts');
  const start = src.indexOf('scriptSrc: [');
  const end = src.indexOf('styleSrc: [');
  assert.ok(start >= 0 && end > start, 'scriptSrc block not found');

  const block = src.slice(start, end);
  assert.doesNotMatch(block, /'unsafe-inline'/, "script-src must not include 'unsafe-inline'");
  assert.doesNotMatch(block, /\*\.cloudflare\.com/, 'the Cloudflare wildcard must not return');
  assert.match(block, /'wasm-unsafe-eval'/, 'libsodium WASM still needs wasm-unsafe-eval');
});

test('web/index.html: no inline <script> (strict CSP prerequisite)', () => {
  const html = read('../../web/index.html');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, 'script without a src attribute');
  assert.match(
    html,
    /<script type="module" src="\/src\/main\.tsx"><\/script>/,
    'the entry point must stay an external module'
  );
});

test('nginx: the app document uses COOP/COEP for SQLite OPFS', () => {
  const conf = read('../../ops/nginx/nyx.conf');
  const app = conf.slice(conf.indexOf('server_name app.nyx.example;'));
  const rootStart = app.indexOf('location / {');
  const rootEnd = app.indexOf('location /assets/', rootStart);
  assert.ok(rootStart >= 0 && rootEnd > rootStart, 'app location / not found');
  const root = app.slice(rootStart, rootEnd);
  assert.match(root, /add_header Cross-Origin-Opener-Policy "same-origin" always;/);
  assert.match(root, /add_header Cross-Origin-Embedder-Policy "require-corp" always;/);
});

test('nginx: app CSP without the Cloudflare wildcard in script-src', () => {
  const conf = read('../../ops/nginx/nyx.conf');
  const match = conf.match(/set \$app_csp "([^"]+)"/);
  assert.ok(match, '$app_csp directive not found');
  const csp = match![1]!;

  const scriptSrc = csp
    .split(';')
    .map((directive) => directive.trim())
    .find((directive) => directive.startsWith('script-src'));
  assert.ok(scriptSrc, 'script-src not found in $app_csp');
  assert.doesNotMatch(scriptSrc!, /'unsafe-inline'/, "script-src must not have 'unsafe-inline'");
  assert.doesNotMatch(scriptSrc!, /\*\.cloudflare\.com/, 'the Cloudflare wildcard must be removed');
  assert.match(scriptSrc!, /'wasm-unsafe-eval'/);
});
