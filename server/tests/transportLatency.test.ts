// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only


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

test('the WSS ingress histogram with no observations renders as 0, not missing', () => {
  resetMetricsForTests();
  const text = renderMetricsText();
  assert.match(text, /^nyx_wss_ingress_seconds_bucket\{le="0\.001"\} 0$/m);
  assert.match(text, /^nyx_wss_ingress_seconds_bucket\{le="\+Inf"\} 0$/m);
  assert.match(text, /^nyx_wss_ingress_seconds_sum 0$/m);
  assert.match(text, /^nyx_wss_ingress_seconds_count 0$/m);
});

test('successful work records exactly one observation', async () => {
  resetMetricsForTests();
  const result = await measureWssIngress(async () => 'value');
  assert.equal(result, 'value');
  assert.equal(sample('nyx_wss_ingress_seconds_count'), 1);
  assert.equal(bucket('+Inf'), 1);
  assert.ok((sample('nyx_wss_ingress_seconds_sum') ?? -1) >= 0);
});

test('throwing work is NOT recorded, and the error propagates as-is', async () => {
  resetMetricsForTests();
  const boom = new Error('failed midway');
  await assert.rejects(
    measureWssIngress(async () => {
      throw boom;
    }),
    (error: unknown) => error === boom
  );
  assert.equal(sample('nyx_wss_ingress_seconds_count'), 0);
  assert.equal(bucket('+Inf'), 0);
});

test('units are seconds: 30 ms work does not fall outside all buckets', async () => {
  resetMetricsForTests();
  await measureWssIngress(() => new Promise((resolve) => setTimeout(resolve, 30)));

  assert.equal(bucket('0.025'), 0, 'must not be recorded below 25 ms');
  assert.equal(bucket('2.5'), 1, 'duration must be within the seconds bucket range');
  assert.equal(bucket('+Inf'), 1);

  const sum = sample('nyx_wss_ingress_seconds_sum') ?? -1;
  assert.ok(sum >= 0.02 && sum < 2.5, `sum outside a sensible range: ${sum}`);
});
