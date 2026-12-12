// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/28 Tier 0 / docs/43 §43.3.3] At-rest secrets — helper contract.
 *
 * What is locked here is the privacy promise against a DB dump (adversary A1):
 *  - a low-entropy identifier must be indexed with a pepper from env
 *    (not an unkeyed hash that can be enumerated),
 *  - a client-held token may only be stored as a hash (the adminSecretHash
 *    pattern) — there is no plaintext branch any more,
 *  - a value the server must read back (routing/push endpoint) is stored as a
 *    deterministic `ENC2:<keyId>:<body>` seal with AAD binding the key id.
 *
 * The old format (bare base64url / key id `0`) is NOT read any more: single
 * version, not a gradual migration.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { env } from '../src/config.js';
import {
  AT_REST_ENVELOPE_V2,
  PEPPER_SEAL_KEY_ID,
  atRestStatus,
  clearAtRestSecretCacheForTests,
  credentialTokenMatches,
  getAtRestKeyring,
  getAtRestPepper,
  generateShareId,
  hashCredentialToken,
  identifierLookupCandidates,
  isSearchableIdentifier,
  isShareId,
  openAtRest,
  pepperedIdentifier,
  sealAtRest,
  sealedKeyId,
} from '../src/utils/atRestSecrets.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(path.join(here, p), 'utf8');

/** Set a pepper for the callback's duration (sync OR async), then restore cache/env. */
async function withPepper<T>(pepper: string, fn: () => T | Promise<T>): Promise<T> {
  const prev = process.env.NYX_AT_REST_PEPPER;
  process.env.NYX_AT_REST_PEPPER = pepper;
  clearAtRestSecretCacheForTests();
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.NYX_AT_REST_PEPPER;
    else process.env.NYX_AT_REST_PEPPER = prev;
    clearAtRestSecretCacheForTests();
  }
}

test('pepper: identifier deterministik tapi berubah saat pepper berubah', async () => {
  const raw = '203.0.113.7';
  const a = await withPepper('pepper-satu', () => pepperedIdentifier(raw));
  const aAgain = await withPepper('pepper-satu', () => pepperedIdentifier(raw));
  const b = await withPepper('pepper-dua', () => pepperedIdentifier(raw));

  assert.equal(a, aAgain, 'nilai sama + pepper sama → hash sama (lookup by equality tetap jalan)');
  assert.notEqual(a, b, 'pepper berbeda → hash berbeda (rainbow table global tidak berlaku)');
  assert.notEqual(a, raw, 'nilai mentah tidak pernah tersimpan');
  assert.match(a, /^[a-f0-9]{64}$/, 'bentuk 64-hex');
});

test('pepper: dump DB tanpa pepper tidak bisa membalik IP/fingerprint', async () => {
  // Simulate attacker A1: it holds a hash from the dump but not the pepper.
  const dumped = await withPepper('pepper-produksi', () => pepperedIdentifier('1.2.3.4'));
  const attackerGuess = await withPepper('tebakan-attacker', () => pepperedIdentifier('1.2.3.4'));
  assert.notEqual(dumped, attackerGuess, 'menebak IP tanpa pepper tidak menghasilkan hash yang sama');
});

test('[docs/35 Fase 4 — R5] identifierLookupCandidates: hanya bentuk hash, tidak pernah nilai mentah', async () => {
  const clientHash = 'A'.repeat(43);
  const candidates = await withPepper('p', () => identifierLookupCandidates(clientHash));
  assert.equal(candidates.length, 1, 'hash klien → satu kandidat (ter-pepper)');
  assert.equal(candidates[0], await withPepper('p', () => pepperedIdentifier(clientHash)));

  // R5: a raw value (username/email) must never be a lookup candidate.
  const rawCandidates = await withPepper('p', () => identifierLookupCandidates('alice@example.com'));
  assert.deepEqual(rawCandidates, [await withPepper('p', () => pepperedIdentifier('alice@example.com'))]);
  assert.equal(rawCandidates.includes('alice@example.com'), false, 'nilai mentah tidak pernah dikirim ke DB');
});

test('identifierLookupCandidates: 64-hex (echo server) dipakai apa adanya sebagai satu-satunya kandidat', async () => {
  const pepperedEcho = await withPepper('p', () => pepperedIdentifier('A'.repeat(43)));
  const candidates = await withPepper('p', () => identifierLookupCandidates(pepperedEcho));
  assert.deepEqual(candidates, [pepperedEcho]);
  assert.deepEqual(
    await withPepper('p', () => identifierLookupCandidates(pepperedEcho.toUpperCase())),
    [pepperedEcho],
    'hex dinormalisasi ke lowercase',
  );
});

test('isSearchableIdentifier: 43-char base64url, 64-hex, atau shareId `s1_`', async () => {
  assert.equal(isSearchableIdentifier('A'.repeat(43)), true);
  assert.equal(isSearchableIdentifier('a'.repeat(64)), true);
  assert.equal(isSearchableIdentifier(generateShareId()), true);
  assert.equal(isSearchableIdentifier('alice'), false);
  assert.equal(isSearchableIdentifier('alice@example.com'), false);
  assert.equal(isSearchableIdentifier('A'.repeat(42)), false);
  assert.equal(isSearchableIdentifier('z'.repeat(64)), false);
  assert.equal(isSearchableIdentifier('s1_' + 'A'.repeat(42)), false, 'shareId harus 43 char setelah prefiks');
});

test('[docs/28 §R5] generateShareId: acak, berprefiks, dan tidak memakai pepper', async () => {
  const ids = Array.from({ length: 50 }, () => generateShareId());
  assert.equal(new Set(ids).size, ids.length, 'setiap shareId unik');
  for (const id of ids) {
    assert.match(id, /^s1_[A-Za-z0-9_-]{43}$/);
    assert.equal(isShareId(id), true);
  }
  assert.equal(isShareId('A'.repeat(43)), false, 'hash lama bukan shareId');
  assert.equal(isShareId('s1_' + 'A'.repeat(44)), false);
  assert.equal(isShareId(undefined), false);

  // The shareId is random: the same value stays identical under a different pepper
  // (route search mem-branch ke kolom shareId, bukan ke blind index).
  const id = generateShareId();
  const a = await withPepper('p-satu', () => isShareId(id));
  const b = await withPepper('p-dua', () => isShareId(id));
  assert.equal(a, b);
});

test('hashCredentialToken: SHA-256 hex (pola adminSecretHash)', () => {
  const token = 'a'.repeat(64); // authSecret legacy = 64 hex, sama panjang dengan hash-nya
  const expected = createHash('sha256').update(token).digest('hex');
  assert.equal(hashCredentialToken(token), expected);
  assert.match(hashCredentialToken('pendek'), /^[a-f0-9]{64}$/);
});

test('credentialTokenMatches: hanya nilai tersimpan ber-hash yang diterima', () => {
  const token = 'b'.repeat(64);
  const storedHashed = hashCredentialToken(token);

  assert.equal(credentialTokenMatches(storedHashed, token), true, 'token benar melawan nilai tersimpan (hash)');
  assert.equal(credentialTokenMatches(token, token), false, 'plaintext (pra-hash) TIDAK lagi mengotorisasi');
  assert.equal(credentialTokenMatches(storedHashed, 'c'.repeat(64)), false, 'token salah ditolak');
  assert.equal(credentialTokenMatches(null, token), false, 'tanpa secret tersimpan → tidak ada akses');
  assert.equal(credentialTokenMatches(storedHashed, ''), false, 'presentasi kosong ditolak');
});

test('sealAtRest: ENC2 deterministik, AAD mengikat id kunci, format lama ditolak', async () => {
  const value = 'sample-api-key-rahasia';

  await withPepper('p-seal', async () => {
    const sealedA = await sealAtRest(value);
    const sealedB = await sealAtRest(value);
    assert.equal(sealedA, sealedB, 'plaintext sama → sealed sama (kolom tetap bisa di-lookup)');
    assert.match(sealedA, new RegExp(`^${AT_REST_ENVELOPE_V2}:${PEPPER_SEAL_KEY_ID}:`), 'selalu ber-prefiks id kunci');
    assert.equal(sealedKeyId(sealedA), PEPPER_SEAL_KEY_ID);

    const other = await sealAtRest(`${value}-lain`);
    assert.notEqual(sealedA, other, 'plaintext beda → sealed beda');

    assert.equal(await openAtRest(sealedA), value, 'roundtrip dengan pepper yang sama');

    // Tamper: one character changed → AEAD refuses (null, not a throw).
    const tampered = `${sealedA.slice(0, -1)}${sealedA.slice(-1) === 'A' ? 'B' : 'A'}`;
    assert.equal(await openAtRest(tampered), null, 'ciphertext diubah → null');

    // The single-key era format (bare base64url) is not a valid envelope.
    const bare = Buffer.from('baris-lama-tanpa-prefiks').toString('base64url');
    assert.equal(sealedKeyId(bare), null, 'tanpa prefiks ENC2 = bukan envelope');
    assert.equal(await openAtRest(bare), null, 'baris lama tidak dibaca diam-diam');
    assert.equal(await openAtRest('plaintext-legacy'), null, 'plaintext bukan sealed');
    assert.equal(await openAtRest(null), null);
  });

  // Another pepper (an attacker without the key) cannot open it.
  const sealedProduksi = await withPepper('p-seal', () => sealAtRest(value));
  await withPepper('pepper-attacker', async () => {
    assert.equal(await openAtRest(sealedProduksi), null, 'tanpa pepper yang benar, sealed tidak terbaca');
  });
});

/**
 * Run the callback with a specific key ring. `undefined` = no key ring (only
 * key `p1`). Key material is deliberately short and different per test so a
 * wrong key shows up as a read failure, not a pass.
 */
async function withKeyring<T>(keyring: string | undefined, fn: () => T | Promise<T>): Promise<T> {
  const prevKeyring = process.env.NYX_AT_REST_KEYRING;
  const prevFile = process.env.NYX_AT_REST_KEYRING_FILE;
  delete process.env.NYX_AT_REST_KEYRING_FILE;
  if (keyring === undefined) delete process.env.NYX_AT_REST_KEYRING;
  else process.env.NYX_AT_REST_KEYRING = keyring;
  clearAtRestSecretCacheForTests();
  try {
    return await fn();
  } finally {
    if (prevKeyring === undefined) delete process.env.NYX_AT_REST_KEYRING;
    else process.env.NYX_AT_REST_KEYRING = prevKeyring;
    if (prevFile === undefined) delete process.env.NYX_AT_REST_KEYRING_FILE;
    else process.env.NYX_AT_REST_KEYRING_FILE = prevFile;
    clearAtRestSecretCacheForTests();
  }
}

const KEYRING_2026_11 = JSON.stringify({
  active: 'k2026-11',
  keys: { 'k2026-11': 'materi-kunci-rotasi-november-2026', 'k2026-10': 'materi-kunci-rotasi-oktober-2026' },
});

test('tanpa key ring: kunci p1, selalu ENC2', async () => {
  await withPepper('p-pepper', () => withKeyring(undefined, async () => {
    const sealed = await sealAtRest('nilai-tanpa-keyring');
    assert.match(sealed, new RegExp(`^${AT_REST_ENVELOPE_V2}:${PEPPER_SEAL_KEY_ID}:`));
    assert.equal(sealedKeyId(sealed), PEPPER_SEAL_KEY_ID);
    assert.equal(await openAtRest(sealed), 'nilai-tanpa-keyring');

    const status = atRestStatus();
    assert.equal(status.activeKeyId, PEPPER_SEAL_KEY_ID);
    assert.equal(status.keyCount, 1);
    assert.match(status.envelope, /^ENC2:/);
    assert.equal('legacyReadable' in status, false, 'tidak ada status baca format lama');
    assert.equal(status.custody.provider, 'none');
  }));
});

test('key ring aktif: tulisan ENC2 dengan id aktif, roundtrip, status tanpa materi', async () => {
  await withPepper('p-rotasi', () => withKeyring(KEYRING_2026_11, async () => {
    const sealedA = await sealAtRest('sample-api-key');
    const sealedB = await sealAtRest('sample-api-key');

    assert.match(sealedA, new RegExp(`^${AT_REST_ENVELOPE_V2}:k2026-11:`), 'prefiks memuat id kunci aktif');
    assert.equal(sealedA, sealedB, 'deterministik per kunci → kolom tetap bisa di-lookup');
    assert.equal(sealedKeyId(sealedA), 'k2026-11');
    assert.equal(await openAtRest(sealedA), 'sample-api-key');
    assert.notEqual(await sealAtRest('sample-api-key-lain'), sealedA);

    const status = atRestStatus();
    assert.equal(status.activeKeyId, 'k2026-11');
    assert.equal(status.keyCount, 3, 'dua kunci operator + kunci p1');
    assert.equal(status.custody.provider, 'env');
    assert.equal('legacyReadable' in status, false);
    assert.doesNotMatch(JSON.stringify(status), /materi-kunci/, 'status tidak boleh memuat materi kunci');
  }));
});

test('AAD: memindahkan id kunci pada envelope membuat dekripsi gagal', async () => {
  await withPepper('p-aad', () => withKeyring(KEYRING_2026_11, async () => {
    const sealed = await sealAtRest('user-abc');
    const moved = sealed.replace(':k2026-11:', ':k2026-10:');
    assert.equal(sealedKeyId(moved), 'k2026-10', 'id tetap valid dan kuncinya ada');
    assert.equal(await openAtRest(moved), null, 'AAD mengikat ciphertext ke id kunci aslinya');
  }));
});

test('rotasi key ring: baris kunci lama tetap bisa dibuka, lookup memakai kunci aktif', async () => {
  const KEYRING_2026_10 = JSON.stringify({
    active: 'k2026-10',
    keys: { 'k2026-11': 'materi-kunci-rotasi-november-2026', 'k2026-10': 'materi-kunci-rotasi-oktober-2026' },
  });
  const oldSealed = await withPepper('p-putar', () =>
    withKeyring(KEYRING_2026_10, () => sealAtRest('user-abc'))
  );

  await withPepper('p-putar', () => withKeyring(KEYRING_2026_11, async () => {
    assert.equal(await openAtRest(oldSealed), 'user-abc', 'kunci lama masih di ring → baris bisa dibaca');
    const activeSealed = await sealAtRest('user-abc');
    assert.equal(sealedKeyId(activeSealed), 'k2026-11');
    assert.notEqual(activeSealed, oldSealed, 'tulisan baru selalu kunci aktif');
    // Single-version consequence: a lookup uses only the active key. A row under
    // an old key stays readable while that key id is known, but is not found via
    // `sealAtRest()` — there is no re-seal job (docs/43).
  }));
});

test('fail-closed: key id tak dikenal / key ring rusak', async () => {
  await withPepper('p-fail', () => withKeyring(KEYRING_2026_11, async () => {
    // An envelope from a key missing from the ring (e.g. an operator removed an
    // old key) → null, never a guess or plaintext.
    const orphan = `${AT_REST_ENVELOPE_V2}:k-hilang:${Buffer.from('x'.repeat(40)).toString('base64url')}`;
    assert.equal(sealedKeyId(orphan), 'k-hilang');
    assert.equal(await openAtRest(orphan), null, 'key id tak dikenal = gagal baca terlihat');
    assert.equal(await openAtRest(`${AT_REST_ENVELOPE_V2}:k2026-11:!!bukan-base64!!`), null);
  }));

  const broken = [
    'bukan-json',
    JSON.stringify({ active: 'k1' }),
    JSON.stringify({ active: 'k1', keys: {} }),
    JSON.stringify({ active: 'k2', keys: { k1: 'materi-kunci-yang-cukup-panjang' } }),
    JSON.stringify({ active: PEPPER_SEAL_KEY_ID, keys: { k1: 'materi-kunci-yang-cukup-panjang' } }),
    JSON.stringify({ active: 'k1', keys: { [PEPPER_SEAL_KEY_ID]: 'materi-kunci-yang-cukup-panjang' } }),
    JSON.stringify({ active: 'k1', keys: { k1: 'pendek' } }),
  ];
  for (const keyring of broken) {
    await withPepper('p-fail', () => withKeyring(keyring, async () => {
      assert.throws(() => getAtRestKeyring(), /NYX_AT_REST_KEYRING/, `harus menolak: ${keyring}`);
    }));
  }
});

test('key ring dari file custody (NYX_AT_REST_KEYRING_FILE)', async () => {
  const file = path.join(here, 'tmp-keyring-at-rest.json');
  writeFileSync(file, KEYRING_2026_11, { mode: 0o600 });
  try {
    await withPepper('p-file', async () => {
      const prev = process.env.NYX_AT_REST_KEYRING;
      delete process.env.NYX_AT_REST_KEYRING;
      process.env.NYX_AT_REST_KEYRING_FILE = file;
      clearAtRestSecretCacheForTests();
      try {
        const sealed = await sealAtRest('nilai-dari-file');
        assert.match(sealed, /^ENC2:k2026-11:/);
        assert.equal(await openAtRest(sealed), 'nilai-dari-file');
        assert.equal(atRestStatus().custody.provider, 'file');
        assert.equal(atRestStatus().custody.source, file);
      } finally {
        if (prev === undefined) delete process.env.NYX_AT_REST_KEYRING;
        else process.env.NYX_AT_REST_KEYRING = prev;
        delete process.env.NYX_AT_REST_KEYRING_FILE;
        clearAtRestSecretCacheForTests();
      }
    });
  } finally {
    unlinkSync(file);
  }
});

test('contract: satu format ENC2, tanpa pembaca legacy, pepper produksi wajib env', () => {
  const src = read('../src/utils/atRestSecrets.ts');
  assert.match(src, /NYX_AT_REST_PEPPER/, 'nama env pepper terkunci');
  assert.match(src, /env\.nodeEnv === 'production'[\s\S]*throw new Error/, 'production tanpa pepper = fail-closed');
  assert.doesNotMatch(src, /prisma/i, 'helper ini TIDAK boleh menyentuh DB (kalau tidak, pepper bocor lewat dump)');
  assert.doesNotMatch(src, /LEGACY_SEAL_KEY_ID|sealedLookupCandidates/, 'tidak ada jalur kunci/format lama');
  assert.match(src, /envelopeAad/, 'AAD mengikat id kunci');

  // The asserted provider depends on the process mode — and that mode comes from
  // the `.env` that `config.ts` loads (a self-host dev machine may use
  // NODE_ENV=production yang terisi). Meng-assert cabang dev di lingkungan
  // production' would be a lying test; what is locked is **the branch that is
  // correct for the mode actually running**.
  const prev = process.env.NYX_AT_REST_PEPPER;
  delete process.env.NYX_AT_REST_PEPPER;
  clearAtRestSecretCacheForTests();
  try {
    if (env.nodeEnv === 'production') {
      assert.throws(
        () => getAtRestPepper(),
        /NYX_AT_REST_PEPPER/,
        'production tanpa pepper = fail-closed (bukan pepper turunan dev)'
      );
    } else {
      assert.equal(typeof getAtRestPepper(), 'string', 'non-production: fallback dev agar onboarding tidak putus');
    }
  } finally {
    if (prev !== undefined) process.env.NYX_AT_REST_PEPPER = prev;
    clearAtRestSecretCacheForTests();
  }
});
