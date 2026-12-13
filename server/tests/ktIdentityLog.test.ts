// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  KT_KEY_VERSION_RECOVERY,
  KT_KEY_VERSION_REGISTRATION,
  KT_KEY_VERSION_ROTATION,
  clearKtDedupeForTests,
} from '../src/utils/keyTransparency.js';
import {
  identityKeysChanged,
  publishIdentityKeyChange,
} from '../src/utils/ktIdentityLog.js';
import { pepperedIdentifier } from '../src/utils/atRestSecrets.js';
import { ML_DSA_65_PUBLIC_KEY_BYTES, parseKtValueBytes } from '@nyx/shared';
import { renderMetricsText, resetMetricsForTests } from '../src/utils/metrics.js';

const here = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(join(here, p), 'utf8');

const KT_LIVE_WRITE =
  process.env.NYX_KT_LIVE_WRITE === '1' && Boolean(process.env.KT_V2_SERVER_URL);

const USERNAME_HASH = new Uint8Array(32).fill(0x5a);
const USERNAME_HASH_B64 = Buffer.from(USERNAME_HASH).toString('base64url');
const SIGNING_KEY_V2 = new Uint8Array(ML_DSA_65_PUBLIC_KEY_BYTES).fill(0x44);
const PQ_KEY = new Uint8Array(1216).fill(0x22);

function fakeTransport() {
  const state = { calls: 0, values: [] as Uint8Array[] };
  return {
    state,
    transport: {
      async update(request: Uint8Array) {
        state.calls++;
        state.values.push(request);
        return new Uint8Array(0);
      },
    },
  };
}

function valueFromRequest(request: Uint8Array): Uint8Array {
  const getVarint = (offset: number): { value: number; next: number } => {
    let value = 0;
    let shift = 0;
    let index = offset;
    for (;;) {
      const byte = request[index++]!;
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return { value, next: index };
      shift += 7;
    }
  };
  let offset = 0;
  while (offset < request.length) {
    const key = getVarint(offset);
    const field = key.value >> 3;
    const wire = key.value & 0x7;
    offset = key.next;
    if (wire === 2) {
      const len = getVarint(offset);
      const payload = request.subarray(len.next, len.next + len.value);
      if (field === 2) return payload;
      offset = len.next + len.value;
    } else if (wire === 0) {
      offset = getVarint(offset).next;
    } else {
      throw new Error(`wire type ${wire} tidak didukung di test`);
    }
  }
  throw new Error('field value (2) tidak ditemukan');
}

const metricCount = (result: string): number => {
  const line = renderMetricsText()
    .split('\n')
    .find((l) => l.startsWith('nyx_kt_writes_total{') && l.includes(`result="${result}"`));
  return line ? Number(line.slice(line.lastIndexOf(' ') + 1)) : 0;
};

test('label keyVersion: tiga alur berbeda, bukan angka yang sama di semua tempat', () => {
  assert.deepEqual(
    [KT_KEY_VERSION_REGISTRATION, KT_KEY_VERSION_RECOVERY, KT_KEY_VERSION_ROTATION],
    [1, 2, 3]
  );
});

test('rotasi: identifier milik akun lain ditolak + fail-visible (identifier_mismatch)', async () => {
  resetMetricsForTests();
  clearKtDedupeForTests();
  const { state, transport } = fakeTransport();

  const result = await publishIdentityKeyChange(
    {
      userId: 'user-a',
      usernameHash: USERNAME_HASH_B64,
      pqIdentityKey: PQ_KEY,
      signingKeyV2: SIGNING_KEY_V2,
    },
    {
      transport,
      lookupStoredIdentifier: async () => 'hash-milik-akun-lain',
    }
  );

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'KT_IDENTIFIER_MISMATCH');
  assert.equal(state.calls, 0, 'tidak ada penulisan ke log');
  assert.equal(metricCount('identifier_mismatch'), 1, 'kejadiannya terlihat di metrik');
});

test('rotasi: identifier cocok → entri keyVersion rotasi, material publik saja', async () => {
  resetMetricsForTests();
  clearKtDedupeForTests();
  const { state, transport } = fakeTransport();

  const result = await publishIdentityKeyChange(
    {
      userId: 'user-a',
      usernameHash: USERNAME_HASH_B64,
      pqIdentityKey: PQ_KEY,
      signingKeyV2: SIGNING_KEY_V2,
    },
    {
      transport,
      lookupStoredIdentifier: async () => pepperedIdentifier(USERNAME_HASH_B64),
    }
  );

  assert.equal(result.ok, true, `penulisan gagal: ${result.reason ?? 'unknown'}`);
  assert.equal(state.calls, 1);

  const value = parseKtValueBytes(valueFromRequest(state.values[0]!));
  assert.equal(value.version, 2, 'hanya nilai log v2 yang ditulis');
  assert.equal(value.keyVersion, KT_KEY_VERSION_ROTATION, 'label rotasi, bukan 1/2');
  assert.deepEqual([...value.pqIdentityKey], [...PQ_KEY]);
  assert.deepEqual([...value.signingKeyV2], [...SIGNING_KEY_V2]);
  assert.ok(value.updatedAtDay > 20_000, 'bucket harian (bukan 0 dan bukan epoch detik)');
  assert.equal(metricCount('ok'), 1);
});

test('rotasi: tanpa identifier (klien lama) dilewati dengan alasan yang bisa dibedakan', async () => {
  resetMetricsForTests();
  clearKtDedupeForTests();
  const { state, transport } = fakeTransport();

  const result = await publishIdentityKeyChange(
    { userId: 'user-a', pqIdentityKey: PQ_KEY, signingKeyV2: SIGNING_KEY_V2 },
    { transport, lookupStoredIdentifier: async () => pepperedIdentifier(USERNAME_HASH_B64) }
  );

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'KT_IDENTIFIER_MISSING');
  assert.equal(state.calls, 0);
  assert.equal(metricCount('no_identifier'), 1);
});

test('rotasi: kunci wajib tidak lengkap → invalid (tidak menulis nilai yang salah)', async () => {
  resetMetricsForTests();
  clearKtDedupeForTests();
  const { state, transport } = fakeTransport();

  const result = await publishIdentityKeyChange(
    { userId: 'user-a', usernameHash: USERNAME_HASH_B64, pqIdentityKey: null, signingKeyV2: SIGNING_KEY_V2 },
    { transport, lookupStoredIdentifier: async () => USERNAME_HASH_B64 }
  );

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'IDENTITY_KEYS_MISSING');
  assert.equal(state.calls, 0);
  assert.equal(metricCount('invalid'), 1);
});

test('rotasi: tanpa KT_V2_SERVER_URL dan tanpa transport → no-op (bukan error)', async () => {
  clearKtDedupeForTests();
  const savedV2 = process.env.KT_V2_SERVER_URL;
  delete process.env.KT_V2_SERVER_URL;
  try {
    const result = await publishIdentityKeyChange({
      userId: 'user-a',
      usernameHash: USERNAME_HASH_B64,
      pqIdentityKey: PQ_KEY,
      signingKeyV2: SIGNING_KEY_V2,
    });
    assert.deepEqual(result, { ok: false, skipped: 'DISABLED' });
  } finally {
    if (savedV2 !== undefined) process.env.KT_V2_SERVER_URL = savedV2;
  }
});

test('rotasi: tanpa/keliru kunci ML-DSA-65 → invalid, bukan nilai v1', async () => {
  resetMetricsForTests();
  clearKtDedupeForTests();
  const { state, transport } = fakeTransport();
  const lookupStoredIdentifier = async () => pepperedIdentifier(USERNAME_HASH_B64);

  const missing = await publishIdentityKeyChange(
    {
      userId: 'user-a',
      usernameHash: USERNAME_HASH_B64,
      pqIdentityKey: PQ_KEY,
      signingKeyV2: null,
    },
    { transport, lookupStoredIdentifier }
  );
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'IDENTITY_KEYS_MISSING');

  const wrongLength = await publishIdentityKeyChange(
    {
      userId: 'user-a',
      usernameHash: USERNAME_HASH_B64,
      pqIdentityKey: PQ_KEY,
      signingKeyV2: new Uint8Array(32),
    },
    { transport, lookupStoredIdentifier }
  );
  assert.equal(wrongLength.ok, false);
  assert.equal(wrongLength.reason, 'KT_V2_SIGNING_KEY_INVALID');
  assert.equal(state.calls, 0, 'tidak ada penulisan ke log');
  assert.equal(metricCount('invalid'), 2);
});

test('identityKeysChanged: upload ulang yang sama bukan rotasi', () => {
    const before = { pqPublicKey: PQ_KEY, signingKeyV2: SIGNING_KEY_V2 };
  assert.equal(
    identityKeysChanged(before, { pqIdentityKey: PQ_KEY, signingKeyV2: SIGNING_KEY_V2 }),
    false,
    'material identik → tidak ada entri log'
  );
  assert.equal(
    identityKeysChanged(before, { pqIdentityKey: new Uint8Array(1216).fill(0x44), signingKeyV2: SIGNING_KEY_V2 }),
    true,
    'kunci identitas PQ berubah'
  );

  assert.equal(
    identityKeysChanged(before, { pqIdentityKey: PQ_KEY, signingKeyV2: new Uint8Array(ML_DSA_65_PUBLIC_KEY_BYTES).fill(0x45) }),
    true,
    'kunci tanda tangan berubah'
  );
  assert.equal(
    identityKeysChanged(null, { pqIdentityKey: PQ_KEY, signingKeyV2: SIGNING_KEY_V2 }),
    true,
    'belum ada identitas tercatat → entri pertama'
  );
});

test('live: entri rotasi masuk ke binary KT (opt-in NYX_KT_LIVE_WRITE=1)', { skip: !KT_LIVE_WRITE }, async () => {
  clearKtDedupeForTests();
  const hash = new Uint8Array(32);
  for (let i = 0; i < hash.length; i++) hash[i] = (i * 13 + (Date.now() % 251)) & 0xff;
  const usernameHash = Buffer.from(hash).toString('base64url');
  const rotated = new Uint8Array(1216).fill(0x77);

  const result = await publishIdentityKeyChange(
    {
      userId: 'user-a',
      usernameHash,
      pqIdentityKey: rotated,
      signingKeyV2: SIGNING_KEY_V2,
    },
    { lookupStoredIdentifier: async () => pepperedIdentifier(usernameHash) }
  );

  assert.equal(result.ok, true, `penulisan rotasi gagal: ${result.reason ?? 'unknown'}`);
  assert.ok(result.treeSize !== null && result.treeSize >= 1n, 'ukuran pohon bertambah');
});

test('guard: penulisan live hanya dengan opt-in eksplisit', () => {
  for (const file of ['ktIdentityLog.test.ts', 'keyTransparency.test.ts'] as const) {
    const source = read(file);
    assert.match(source, /skip: !KT_LIVE_WRITE/, `${file}: gate = opt-in eksplisit`);
    assert.doesNotMatch(
      source,
      /\{ skip: !process\.env\.KT_V2_SERVER_URL \}/,
      `${file}: jangan gate hanya dari KT_V2_SERVER_URL (server/.env mengisinya)`
    );
  }
});

test('wiring: dua jalur rotasi memanggil penulis log (fire-and-forget)', () => {
  const routes: Array<[string, string]> = [
    ['../src/routes/auth.ts', 'login (re-sync kunci lokal)'],
    ['../src/routes/keys.ts', 'POST /keys/prekey-bundle'],
  ];

  for (const [file, label] of routes) {
    const source = read(file);
    assert.match(source, /publishIdentityKeyChange\(/, `${file}: ${label} harus menulis entri log`);
    assert.match(source, /void publishIdentityKeyChange\(/, `${file}: ${label} harus fire-and-forget`);
    assert.match(source, /identityKeysChanged\(/, `${file}: ${label} harus menyaring upload ulang`);
    assert.doesNotMatch(
      source,
      /await publishIdentityKeyChange\(/,
      `${file}: ${label} tidak boleh menahan respons`
    );
  }
});



test('wiring: tidak ada jalur backfill login (dihapus di pass-19)', () => {
  const auth = read('../src/routes/auth.ts');
  assert.doesNotMatch(auth, /backfillKtV2IdentityOnLogin|KT_V2_BACKFILL_ON_LOGIN/);
  const log = read('../src/utils/ktIdentityLog.ts');
  assert.doesNotMatch(log, /backfillKtV2IdentityOnLogin|KtV2Backfill/);
});
