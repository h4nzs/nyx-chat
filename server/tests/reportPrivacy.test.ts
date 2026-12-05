// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [AUDIT laporan] Webhook pihak ketiga tidak boleh memuat identitas.
 *
 * Discord hanya menerima reportId opaque + jenis + waktu. Detail (pelapor,
 * terlapor, judul, isi) disimpan ter-seal di server dan dibuka lewat konsol
 * admin, bukan dikirim ke Discord.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { buildDiscordReportPayload } from '../src/utils/reportDiscord.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(path.join(here, p), 'utf8');

test('payload Discord hanya berisi reportId, jenis, dan waktu', () => {
  const timestamp = new Date('2026-12-05T10:00:00.000Z');
  const payload = buildDiscordReportPayload({
    reportId: '6f1c8c1e-0000-4000-8000-000000000000',
    kind: 'USER',
    timestamp,
  });
  const serialized = JSON.stringify(payload);

  assert.match(serialized, /6f1c8c1e-0000-4000-8000-000000000000/, 'id laporan harus ada untuk pencocokan');
  assert.match(serialized, /USER/);
  assert.match(serialized, /2026-12-05T10:00:00\.000Z/);
  assert.doesNotMatch(serialized, /user-?id/i, 'tidak ada field userId');
  assert.doesNotMatch(serialized, /device/i, 'tidak ada info perangkat');
  assert.doesNotMatch(serialized, /reporter|reported/i, 'tidak ada peran pelapor/terlapor');
});

test('route laporan menyimpan detail ter-seal dan memakai payload opaque', () => {
  const src = read('../src/routes/reports.ts');

  assert.match(src, /sealAtRest\(reporter\.id\)/, 'pelapor disimpan ter-seal');
  assert.match(src, /sealAtRest\(reportedUserId\)/, 'terlapor disimpan ter-seal');
  assert.match(src, /sealAtRest\(title\)/);
  assert.match(src, /sealAtRest\(description\)/);
  assert.match(src, /buildDiscordReportPayload/, 'webhook memakai builder tanpa identitas');
  assert.doesNotMatch(src, /deviceInfo/, 'device info tidak lagi diterima/diteruskan');
  assert.doesNotMatch(src, /value: `ID: \\`/, 'payload lama dengan ID mentah tidak boleh kembali');
});

test('konsol admin membuka detail laporan (satu-satunya jalur identitas)', () => {
  const admin = read('../src/routes/admin.ts');
  assert.match(admin, /router\.get\('\/reports'/, 'endpoint daftar laporan ada');
  assert.match(admin, /openAtRest\(row\.reporterSealed\)/);
  assert.match(admin, /openAtRest\(row\.reportedSealed\)/);
  assert.match(admin, /requireAdmin/, 'hanya role admin');
});
