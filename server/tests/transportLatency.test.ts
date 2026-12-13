// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].


import test from 'node:test';
import assert from 'node:assert/strict';
import { renderMetricsText, resetMetricsForTests } from '../src/utils/metrics.js';
import { measureWssIngress } from '../src/utils/transportLatency.js';

const sample = (name: string): number | null => {
  const line = renderMetricsText()
    .split('\n')
    .find((candidate) => candidate.startsWith(`${name} `));
  return line ? Number(line.slice(line.lastIndexOf(' ') + 1)) : null;
};

const bucket = (bound: string): number | null => {
  const line = renderMetricsText()
    .split('\n')
    .find((candidate) => candidate.startsWith(`nyx_wss_ingress_seconds_bucket{le="${bound}"} `));
  return line ? Number(line.slice(line.lastIndexOf(' ') + 1)) : null;
};

test('histogram ingress WSS tanpa observasi dirender sebagai 0, bukan hilang', () => {
  resetMetricsForTests();
  const text = renderMetricsText();
  assert.match(text, /^nyx_wss_ingress_seconds_bucket\{le="0\.001"\} 0$/m);
  assert.match(text, /^nyx_wss_ingress_seconds_bucket\{le="\+Inf"\} 0$/m);
  assert.match(text, /^nyx_wss_ingress_seconds_sum 0$/m);
  assert.match(text, /^nyx_wss_ingress_seconds_count 0$/m);
});

test('pengerjaan yang berhasil mencatat tepat satu observasi', async () => {
  resetMetricsForTests();
  const result = await measureWssIngress(async () => 'nilai');
  assert.equal(result, 'nilai');
  assert.equal(sample('nyx_wss_ingress_seconds_count'), 1);
  assert.equal(bucket('+Inf'), 1);
  assert.ok((sample('nyx_wss_ingress_seconds_sum') ?? -1) >= 0);
});

test('pengerjaan yang melempar TIDAK dicatat, dan error diteruskan apa adanya', async () => {
  resetMetricsForTests();
  const boom = new Error('gagal di tengah');
  await assert.rejects(
    measureWssIngress(async () => {
      throw boom;
    }),
    (error: unknown) => error === boom
  );
  assert.equal(sample('nyx_wss_ingress_seconds_count'), 0);
  assert.equal(bucket('+Inf'), 0);
});

test('satuannya detik: pengerjaan 30 ms tidak jatuh di luar semua bucket', async () => {
  resetMetricsForTests();
  await measureWssIngress(() => new Promise((resolve) => setTimeout(resolve, 30)));

  assert.equal(bucket('0.025'), 0, 'tidak boleh tercatat di bawah 25 ms');
  assert.equal(bucket('2.5'), 1, 'durasi harus di dalam rentang bucket detik');
  assert.equal(bucket('+Inf'), 1);

  const sum = sample('nyx_wss_ingress_seconds_sum') ?? -1;
  assert.ok(sum >= 0.02 && sum < 2.5, `sum di luar rentang wajar: ${sum}`);
});
