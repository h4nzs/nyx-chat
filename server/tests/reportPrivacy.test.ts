// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { buildDiscordReportPayload } from '../src/utils/reportDiscord.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(path.join(here, p), 'utf8');

test('the Discord payload contains only reportId, type, and time', () => {
  const timestamp = new Date('2026-12-05T10:00:00.000Z');
  const payload = buildDiscordReportPayload({
    reportId: '6f1c8c1e-0000-4000-8000-000000000000',
    kind: 'USER',
    timestamp,
  });
  const serialized = JSON.stringify(payload);

  assert.match(serialized, /6f1c8c1e-0000-4000-8000-000000000000/, 'the report id must exist for matching');
  assert.match(serialized, /USER/);
  assert.match(serialized, /2026-12-05T10:00:00\.000Z/);
  assert.doesNotMatch(serialized, /user-?id/i, 'no userId field');
  assert.doesNotMatch(serialized, /device/i, 'no device info');
  assert.doesNotMatch(serialized, /reporter|reported/i, 'no reporter/reported role');
});

test('the report route stores sealed details and uses an opaque payload', () => {
  const src = read('../src/routes/reports.ts');

  assert.match(src, /sealAtRest\(reporter\.id\)/, 'the reporter is stored sealed');
  assert.match(src, /sealAtRest\(reportedUserId\)/, 'the reported user is stored sealed');
  assert.match(src, /sealAtRest\(title\)/);
  assert.match(src, /sealAtRest\(description\)/);
  assert.match(src, /buildDiscordReportPayload/, 'the webhook uses an identity-free builder');
  assert.doesNotMatch(src, /deviceInfo/, 'device info is no longer accepted/forwarded');
  assert.doesNotMatch(src, /value: `ID: \\`/, 'the old payload with a raw ID must not return');
});

test('the admin console opens report details (the only identity path)', () => {
  const admin = read('../src/routes/admin.ts');
  assert.match(admin, /router\.get\('\/reports'/, 'the report list endpoint exists');
  assert.match(admin, /openAtRest\(row\.reporterSealed\)/);
  assert.match(admin, /openAtRest\(row\.reportedSealed\)/);
  assert.match(admin, /requireAdmin/, 'admin role only');
});
