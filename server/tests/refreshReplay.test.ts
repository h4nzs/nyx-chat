// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * Regresi bug 2026-10-18: logout sendiri saat idle + `/login?reason=revoked`
 * di perangkat yang sama.
 *
 * Yang dikunci terhadap util klasifikasi:
 *   1. Family tanpa token hidup → `session_ended` (401 biasa; BUKAN alarm
 *      hijack, karena tidak ada sesi hidup yang perlu dilindungi).
 *   2. Token yang merupakan pendahulu LANGSUNG dari tip yang masih segar →
 *      `benign` (retry setelah respons rotasi hilang / tab freeze).
 *   3. Di luar jendela toleransi → `reuse`.
 *   4. Penerus bukan langsung (token sudah lama ditinggalkan) → `reuse`,
 *      walaupun tip masih segar.
 *   5. Env `REFRESH_REPLAY_GRACE_MS` tidak boleh membuka jendela tak terbatas.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_REFRESH_REPLAY_GRACE_MS,
  MAX_REFRESH_REPLAY_GRACE_MS,
  classifyRefreshReplay,
  loadLiveRefreshTip,
  refreshReplayGraceMs,
  sessionEndedError,
  type LiveRefreshTip,
  type RefreshReplayDb,
} from '../src/utils/refreshReplay.js';

const NOW = 1_800_000_000_000;

function tip(overrides: Partial<LiveRefreshTip> = {}): LiveRefreshTip {
  return {
    id: 'tip-id',
    replacesId: 'presented-id',
    createdAt: new Date(NOW - 1_000),
    ...overrides,
  };
}

test('family tanpa token hidup → session_ended, bukan alarm hijack', () => {
  assert.equal(
    classifyRefreshReplay({ presentedId: 'presented-id', tip: null, now: NOW }),
    'session_ended',
  );
  const err = sessionEndedError();
  assert.equal(err.status, 401);
  assert.match(err.message, /Session has ended/);
});

test('retry setelah respons rotasi hilang (pendahulu langsung, masih segar) → benign', () => {
  // Skenario nyata: POST /refresh timeout 30 s, klien mengulang dengan rt lama
  // sementara server sudah membuat tip-nya.
  assert.equal(
    classifyRefreshReplay({ presentedId: 'presented-id', tip: tip(), now: NOW }),
    'benign',
  );
});

test('di luar jendela toleransi → reuse', () => {
  const stale = tip({ createdAt: new Date(NOW - DEFAULT_REFRESH_REPLAY_GRACE_MS - 1) });
  assert.equal(
    classifyRefreshReplay({ presentedId: 'presented-id', tip: stale, now: NOW }),
    'reuse',
  );
});

test('tip bukan penerus langsung → tetap reuse walau baru dibuat', () => {
  // Token dari beberapa rotasi lalu (bukan pendahulu langsung) tidak boleh
  // dianggap retry — ini pola replay token lama.
  assert.equal(
    classifyRefreshReplay({
      presentedId: 'presented-id',
      tip: tip({ replacesId: 'some-other-token' }),
      now: NOW,
    }),
    'reuse',
  );
  assert.equal(
    classifyRefreshReplay({ presentedId: 'presented-id', tip: tip({ replacesId: null }), now: NOW }),
    'reuse',
  );
});

test('tip dengan createdAt di masa depan tidak dianggap benign (clock skew)', () => {
  assert.equal(
    classifyRefreshReplay({
      presentedId: 'presented-id',
      tip: tip({ createdAt: new Date(NOW + 5_000) }),
      now: NOW,
    }),
    'reuse',
  );
});

/**
 * [AUDIT P17-01] Fake DB dengan bentuk baris nyata: setiap token hasil rotasi
 * menyimpan `replacedById` = pendahulunya. Fake ikut menerapkan `revokedAt: null`
 * dan orderBy, jadi loader diuji terhadap data yang benar-benar ada di DB.
 */
interface FakeRow {
  id: string;
  familyId: string;
  deviceId: string;
  replacedById: string | null;
  createdAt: Date;
  revokedAt: Date | null;
}

function fakeRefreshDb(rows: FakeRow[]): { db: RefreshReplayDb; calls: Array<{ where: Record<string, unknown> }> } {
  const calls: Array<{ where: Record<string, unknown> }> = [];
  const db: RefreshReplayDb = {
    refreshToken: {
      async findFirst(args) {
        calls.push({ where: args.where as unknown as Record<string, unknown> });
        const live = rows
          .filter((row) => row.familyId === args.where.familyId && row.deviceId === args.where.deviceId && row.revokedAt === null)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        const row = live[0];
        return row ? { id: row.id, replacedById: row.replacedById, createdAt: row.createdAt } : null;
      },
    },
  };
  return { db, calls };
}

test('tip hidup dibaca tanpa filter replacedById, sehingga retry rotasi benar-benar benign', async () => {
  const t0 = new Date(NOW - 10_000);
  const t1 = new Date(NOW - 1_000);
  const { db, calls } = fakeRefreshDb([
    // R1 sudah dipakai untuk rotasi (revoked), R2 hidup dan menunjuk R1.
    { id: 'r1', familyId: 'fam', deviceId: 'dev', replacedById: null, createdAt: t0, revokedAt: new Date(NOW - 1_000) },
    { id: 'r2', familyId: 'fam', deviceId: 'dev', replacedById: 'r1', createdAt: t1, revokedAt: null },
  ]);

  const tip = await loadLiveRefreshTip(db, 'fam', 'dev');
  assert.deepEqual(tip, { id: 'r2', replacesId: 'r1', createdAt: t1 });
  // Regresi: filter `replacedById: null` membuat tip selalu null (R2 menunjuk R1).
  assert.equal('replacedById' in (calls[0]?.where ?? {}), false);
  assert.equal(
    classifyRefreshReplay({ presentedId: 'r1', tip, now: NOW }),
    'benign',
  );
});

test('rantai sudah maju dua langkah → bukan penerus langsung, tetap reuse', async () => {
  const { db } = fakeRefreshDb([
    { id: 'r1', familyId: 'fam', deviceId: 'dev', replacedById: null, createdAt: new Date(NOW - 30_000), revokedAt: new Date(NOW - 20_000) },
    { id: 'r2', familyId: 'fam', deviceId: 'dev', replacedById: 'r1', createdAt: new Date(NOW - 20_000), revokedAt: new Date(NOW - 5_000) },
    { id: 'r3', familyId: 'fam', deviceId: 'dev', replacedById: 'r2', createdAt: new Date(NOW - 5_000), revokedAt: null },
  ]);

  const tip = await loadLiveRefreshTip(db, 'fam', 'dev');
  assert.equal(tip?.id, 'r3');
  assert.equal(
    classifyRefreshReplay({ presentedId: 'r1', tip, now: NOW }),
    'reuse',
  );
});

test('family tanpa token hidup → loader null → session_ended', async () => {
  const { db } = fakeRefreshDb([
    { id: 'r1', familyId: 'fam', deviceId: 'dev', replacedById: null, createdAt: new Date(NOW - 10_000), revokedAt: new Date(NOW - 5_000) },
  ]);
  const tip = await loadLiveRefreshTip(db, 'fam', 'dev');
  assert.equal(tip, null);
  assert.equal(
    classifyRefreshReplay({ presentedId: 'r1', tip, now: NOW }),
    'session_ended',
  );
});

test('grace dari env: default saat kosong/invalid, di-clamp ke maksimum', () => {
  assert.equal(refreshReplayGraceMs({}), DEFAULT_REFRESH_REPLAY_GRACE_MS);
  assert.equal(refreshReplayGraceMs({ REFRESH_REPLAY_GRACE_MS: '' }), DEFAULT_REFRESH_REPLAY_GRACE_MS);
  assert.equal(refreshReplayGraceMs({ REFRESH_REPLAY_GRACE_MS: 'abc' }), DEFAULT_REFRESH_REPLAY_GRACE_MS);
  assert.equal(refreshReplayGraceMs({ REFRESH_REPLAY_GRACE_MS: '-5' }), DEFAULT_REFRESH_REPLAY_GRACE_MS);
  assert.equal(refreshReplayGraceMs({ REFRESH_REPLAY_GRACE_MS: '60000' }), 60_000);
  assert.equal(
    refreshReplayGraceMs({ REFRESH_REPLAY_GRACE_MS: String(MAX_REFRESH_REPLAY_GRACE_MS * 10) }),
    MAX_REFRESH_REPLAY_GRACE_MS,
  );
});
