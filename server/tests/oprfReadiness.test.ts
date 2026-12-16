// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { oprfReadinessVerdict } from '../src/utils/oprfReadiness.js';

test('oprf readiness: all accounts indexed and the gate is on → ready', () => {
  const verdict = oprfReadinessVerdict(
    { total: 10, indexed: 10, malformed: 0 },
    { requireReady: true, oprfEnabled: true }
  );
  assert.equal(verdict.ready, true);
  assert.equal(verdict.code, 0);
  assert.equal(verdict.missing, 0);
  assert.match(verdict.lines.join('\n'), /safe to enable PIR/);
});

test('oprf readiness: old accounts without an index are not ready, but exit 0 without --require-ready', () => {
  const counts = { total: 10, indexed: 7, malformed: 0 };
  const relaxed = oprfReadinessVerdict(counts, { requireReady: false, oprfEnabled: true });
  assert.equal(relaxed.ready, false);
  assert.equal(relaxed.missing, 3);
  assert.equal(relaxed.code, 0);
  assert.match(relaxed.lines.join('\n'), /will be filled at the next login/);

  const strict = oprfReadinessVerdict(counts, { requireReady: true, oprfEnabled: true });
  assert.equal(strict.code, 1);
});

test('oprf readiness: the OPRF gate off is always not ready', () => {
  const verdict = oprfReadinessVerdict(
    { total: 5, indexed: 5, malformed: 0 },
    { requireReady: true, oprfEnabled: false }
  );
  assert.equal(verdict.ready, false);
  assert.equal(verdict.code, 1);
  assert.match(verdict.lines.join('\n'), /PIR_OPRF_ENABLED/);
});

test('oprf readiness: malformed indexes count as unusable and are reported as 64-hex', () => {
  const verdict = oprfReadinessVerdict(
    { total: 4, indexed: 4, malformed: 2 },
    { requireReady: true, oprfEnabled: true }
  );
  assert.equal(verdict.ready, false);
  assert.equal(verdict.usable, 2);
  assert.equal(verdict.code, 1);
  assert.match(verdict.lines.join('\n'), /32 bytes of lowercase hex/);
});

test('oprf readiness: empty database is not ready (PIR snapshot rejects empty)', () => {
  const verdict = oprfReadinessVerdict(
    { total: 0, indexed: 0, malformed: 0 },
    { requireReady: true, oprfEnabled: true }
  );
  assert.equal(verdict.ready, false);
  assert.equal(verdict.code, 1);
  assert.match(verdict.lines.join('\n'), /No user yet/);
});
