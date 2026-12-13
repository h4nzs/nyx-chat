// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { KT_VALUE_V2_BYTES, parseKtValueBytes } from '@nyx/shared';

import {
  KT_USERNAME_HASH_PREFIX,
  buildKtLogEntry,
  clearKtDedupeForTests,
  commitKeyTransparencyEntry,
  decodeProtoFields,
  encodeKtUpdateRequest,
  frameGrpcMessage,
  ktEntryTag,
  ktSearchKey,
  parseGrpcFrames,
  publishKeyTransparencyEntry,
  summarizeKtUpdateResponse,
} from '../src/utils/keyTransparency.js';

const here = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(join(here, p), 'utf8');

const USERNAME_HASH = new Uint8Array(32).fill(0x5a);
const PQ_KEY = new Uint8Array(1216).fill(0x22);
const SIGNING_KEY_V2 = new Uint8Array(1952).fill(0x77);
const USERNAME_HASH_B64 = Buffer.from(USERNAME_HASH).toString('base64url');

function varintBytes(value: bigint): Uint8Array {
  const out: number[] = [];
  let v = value;
  while (v > 0x7fn) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return new Uint8Array(out);
}

function field(fieldNo: number, payload: Uint8Array | bigint): Uint8Array {
  if (typeof payload === 'bigint') {
    return new Uint8Array([...varintBytes(BigInt(fieldNo << 3)), ...varintBytes(payload)]);
  }
  return new Uint8Array([
    ...varintBytes(BigInt((fieldNo << 3) | 2)),
    ...varintBytes(BigInt(payload.length)),
    ...payload,
  ]);
}

function buildUpdateResponse(treeSize: bigint, vrfProofLength: number): Uint8Array {
  const treeHead = field(1, treeSize);
  const fullTreeHead = field(1, treeHead);
  const vrfProof = new Uint8Array(vrfProofLength).fill(0x77);
  const parts = [field(1, fullTreeHead), field(2, vrfProof), field(3, new Uint8Array(8))];
  return new Uint8Array(parts.flatMap((p) => [...p]));
}

function validInput(overrides: Partial<Parameters<typeof buildKtLogEntry>[0]> = {}) {
  return {
    usernameHash: USERNAME_HASH_B64,
    pqIdentityKey: PQ_KEY,
    signingKeyV2: SIGNING_KEY_V2,
    keyVersion: 1,
    updatedAtDay: 20_100,
    ...overrides,
  };
}

test('encodeKtUpdateRequest: search key, value, dan flag proof masuk field yang benar', () => {
  const searchKey = ktSearchKey(USERNAME_HASH);
  const value = buildKtLogEntry(validInput({ keyVersion: 3, updatedAtDay: 20_000 })).value;

  const encoded = encodeKtUpdateRequest({ searchKey, value, returnUpdateResponse: true });
  const fields = decodeProtoFields(encoded);

  assert.deepEqual(Array.from(fields.get(1)![0] as Uint8Array), Array.from(searchKey));
  assert.deepEqual(Array.from(fields.get(2)![0] as Uint8Array), Array.from(value));
  assert.equal(fields.get(5)![0], 1n);
  assert.equal(fields.has(3), true);
  assert.equal((fields.get(3)![0] as Uint8Array).length, 0);

  const withoutProof = decodeProtoFields(encodeKtUpdateRequest({ searchKey, value }));
  assert.equal(withoutProof.has(5), false);

  const withConsistency = decodeProtoFields(
    encodeKtUpdateRequest({ searchKey, value, consistency: { last: 7n, distinguished: 9n } })
  );
  const consistency = decodeProtoFields(withConsistency.get(3)![0] as Uint8Array);
  assert.equal(consistency.get(1)![0], 7n);
  assert.equal(consistency.get(2)![0], 9n);
});

test('framing gRPC: header 5 byte, pesan berurutan, sisa terpotong dikembalikan', () => {
  const a = new Uint8Array([1, 2, 3]);
  const b = new Uint8Array([4, 5]);

  const frameA = frameGrpcMessage(a);
  assert.equal(frameA[0], 0, 'flag kompresi 0');
  assert.equal(new DataView(frameA.buffer).getUint32(1, false), 3);
  assert.deepEqual(Array.from(frameA.subarray(5)), [1, 2, 3]);

  const combined = new Uint8Array([...frameA, ...frameGrpcMessage(b), ...frameGrpcMessage(new Uint8Array(0))]);
  const parsed = parseGrpcFrames(combined);
  assert.equal(parsed.messages.length, 3);
  assert.deepEqual(Array.from(parsed.messages[0]!), [1, 2, 3]);
  assert.deepEqual(Array.from(parsed.messages[1]!), [4, 5]);
  assert.equal(parsed.messages[2]!.length, 0);
  assert.equal(parsed.rest.length, 0);

  const partial = new Uint8Array([...frameA, ...frameGrpcMessage(b).subarray(0, 3)]);
  const parsedPartial = parseGrpcFrames(partial);
  assert.equal(parsedPartial.messages.length, 1);
  assert.equal(parsedPartial.rest.length, 3);

  const compressed = frameGrpcMessage(a);
  compressed[0] = 1;
  assert.throws(() => parseGrpcFrames(compressed), /GRPC_COMPRESSED_MESSAGE_UNSUPPORTED/);
});

test('summarizeKtUpdateResponse: ukuran pohon & panjang proof terbaca', () => {
  const summary = summarizeKtUpdateResponse(buildUpdateResponse(42n, 96));
  assert.equal(summary.treeSize, 42n);
  assert.equal(summary.vrfProofLength, 96);
  assert.equal(summary.hasUpdateProof, true);

  assert.deepEqual(summarizeKtUpdateResponse(new Uint8Array(0)), {
    treeSize: null,
    vrfProofLength: null,
    hasUpdateProof: false,
  });
});

test('search key & nilai log v2', () => {
  const searchKey = ktSearchKey(USERNAME_HASH);
  assert.equal(searchKey.length, 33);
  assert.equal(searchKey[0], KT_USERNAME_HASH_PREFIX);
  assert.deepEqual(Array.from(searchKey.subarray(1)), Array.from(USERNAME_HASH));
  assert.throws(() => ktSearchKey(new Uint8Array(16)), /KT_USERNAME_HASH_LENGTH_INVALID/);

  const value = buildKtLogEntry(validInput({ keyVersion: 7, updatedAtDay: 20_145 })).value;
  assert.equal(value.length, KT_VALUE_V2_BYTES);

  const decoded = parseKtValueBytes(value);
  assert.equal(decoded.version, 2);
  assert.equal(decoded.keyVersion, 7);
  assert.equal(decoded.updatedAtDay, 20_145);
  assert.deepEqual(Array.from(decoded.pqIdentityKey.subarray(0, 4)), [0x22, 0x22, 0x22, 0x22]);
  assert.equal(decoded.pqIdentityKey.length, 1216);
  assert.deepEqual(Array.from(decoded.signingKeyV2), Array.from(SIGNING_KEY_V2));
});

test('buildKtLogEntry: entri tidak membocorkan identitas selain search key', () => {
  const entry = buildKtLogEntry(validInput({ keyVersion: 2 }));

  assert.equal(entry.keyVersion, 2);
  assert.equal(entry.searchKey[0], KT_USERNAME_HASH_PREFIX);
  assert.equal(entry.entryTag, ktEntryTag(entry.searchKey));
  assert.equal(entry.entryTag.length, 16);

  const valueHex = Buffer.from(entry.value).toString('hex');
  assert.ok(!valueHex.includes('5a5a5a5a5a5a5a5a'), 'nilai log tidak boleh memuat usernameHash');

  assert.throws(
    () => buildKtLogEntry(validInput({ usernameHash: Buffer.from(new Uint8Array(16)).toString('base64url') })),
    /KT_USERNAME_HASH_LENGTH_INVALID/
  );
  assert.throws(
    () => buildKtLogEntry(validInput({ usernameHash: '' })),
    /KT_USERNAME_HASH_INVALID/
  );
});

test('buildKtLogEntry: bundle tanpa kunci ML-DSA-65 ditolak, bukan ditulis sebagai v1', () => {
  assert.throws(() => buildKtLogEntry(validInput({ signingKeyV2: null })), /KT_V2_SIGNING_KEY_INVALID/);
  assert.throws(
    () => buildKtLogEntry(validInput({ signingKeyV2: new Uint8Array(32) })),
    /KT_V2_SIGNING_KEY_INVALID/
  );
});

test('penulis: idempoten, tidak melempar, dan fail-visible', async () => {
  const previousKtUrl = process.env.KT_V2_SERVER_URL;
  delete process.env.KT_V2_SERVER_URL;
  clearKtDedupeForTests();

  const entry = buildKtLogEntry(validInput());

  assert.deepEqual(await commitKeyTransparencyEntry(entry), { ok: false, skipped: 'DISABLED' });

  let calls = 0;
  const okTransport = {
    async update() {
      calls++;
      return buildUpdateResponse(5n, 96);
    },
  };
  const first = await commitKeyTransparencyEntry(entry, { transport: okTransport, now: 1_000 });
  assert.equal(first.ok, true);
  assert.equal(first.treeSize, 5n);

  const second = await commitKeyTransparencyEntry(entry, { transport: okTransport, now: 2_000 });
  assert.equal(second.skipped, 'DUPLICATE');
  assert.equal(calls, 1);

  const rotated = buildKtLogEntry(
    validInput({ pqIdentityKey: new Uint8Array(1216).fill(0x44), updatedAtDay: 20_101 })
  );
  const afterRotation = await commitKeyTransparencyEntry(rotated, { transport: okTransport, now: 3_000 });
  assert.equal(afterRotation.ok, true);
  assert.equal(calls, 2, 'nilai yang berubah tidak boleh ikut ter-dedupe');

  const third = await commitKeyTransparencyEntry(entry, { transport: okTransport, now: 2_000 + 11 * 60 * 1000 });
  assert.equal(third.ok, true);
  assert.equal(calls, 3);

  const failing = await commitKeyTransparencyEntry(entry, {
    transport: {
      async update() {
        throw new Error('KT_UPDATE_TIMEOUT');
      },
    },
    now: 9_000_000,
  });
  assert.equal(failing.ok, false);
  assert.equal(failing.reason, 'KT_UPDATE_TIMEOUT');

  clearKtDedupeForTests();
  if (previousKtUrl !== undefined) process.env.KT_V2_SERVER_URL = previousKtUrl;
});

test('publishKeyTransparencyEntry: bentuk tidak sah tidak ditulis ke log', async () => {
  let calls = 0;
  const transport = {
    async update() {
      calls++;
      return new Uint8Array(0);
    },
  };

  const bad = await publishKeyTransparencyEntry(
    validInput({ usernameHash: Buffer.from(new Uint8Array(16)).toString('base64url') }),
    { transport }
  );
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'KT_USERNAME_HASH_LENGTH_INVALID');
  assert.equal(calls, 0, 'tidak ada penulisan saat entri tidak sah');

  const good = await publishKeyTransparencyEntry(validInput({ keyVersion: 4 }), { transport });
  assert.equal(good.ok, true);
  assert.equal(calls, 1);
});

test('jalur pemulihan: bentuk ter-pepper dilewati dengan alasan yang bisa dibedakan', async () => {
  const peppered = 'a1'.repeat(32);
  assert.equal(peppered.length, 64);

  let calls = 0;
  const transport = {
    async update() {
      calls++;
      return new Uint8Array(0);
    },
  };
  const entry = {
    pqIdentityKey: PQ_KEY,
    signingKeyV2: SIGNING_KEY_V2,
    keyVersion: 2,
    updatedAtDay: 20_100,
  };

  const skipped = await publishKeyTransparencyEntry({ usernameHash: peppered, ...entry }, { transport });
  assert.equal(skipped.ok, false);
  assert.equal(skipped.reason, 'KT_USERNAME_HASH_LENGTH_INVALID');
  assert.equal(calls, 0, 'bentuk ter-pepper tidak boleh ditulis ke log');

  clearKtDedupeForTests();
  const published = await publishKeyTransparencyEntry({ usernameHash: USERNAME_HASH_B64, ...entry }, { transport });
  assert.equal(published.ok, true, `penulisan KT gagal: ${published.reason ?? 'unknown'}`);
  assert.equal(calls, 1);
});

test('wiring: registrasi (keyVersion 1) + pemulihan (keyVersion 2), fire-and-forget, bucket harian', () => {
  const auth = read('../src/routes/auth.ts');

  const calls = auth.match(/void publishKeyTransparencyEntry\(\{[\s\S]*?\n    \}\);/g) ?? [];
  assert.equal(calls.length, 2, 'dua situs: registrasi + pemulihan akun');

  const versionOne = calls.filter((call) => /keyVersion: KT_KEY_VERSION_REGISTRATION,/.test(call));
  const versionTwo = calls.filter((call) => /keyVersion: KT_KEY_VERSION_RECOVERY,/.test(call));
  assert.equal(versionOne.length, 1, 'registrasi menulis dengan label registrasi');
  assert.equal(versionTwo.length, 1, 'pemulihan menulis dengan label pemulihan');
  assert.doesNotMatch(auth, /keyVersion: [0-9]+,\n\s+updatedAtDay/, 'tidak ada label alur berbentuk angka sihir');

  for (const call of calls) {
    assert.doesNotMatch(call, /await publishKeyTransparencyEntry/, 'log tidak boleh memblokir respons');
    assert.match(
      call,
      /updatedAtDay: Math\.floor\(dayBucket\(\)\.getTime\(\) \/ 86_400_000\),/,
      'updatedAtDay = bucket harian'
    );
    assert.match(call, /pqIdentityKey: Buffer\.from\(pqPublicKey, 'base64url'\),/);
    assert.match(call, /signingKeyV2: Buffer\.from\(signingKeyV2, 'base64url'\),/);
    assert.doesNotMatch(
      call,
      /userId|passwordHash|encryptedPrivateKey|fingerprint|installationTag|req\.ip/,
      'log publik tidak boleh memuat identitas/rahasia'
    );
  }

  let cursor = 0;
  for (const label of ['registrasi', 'pemulihan'] as const) {
    const publishIndex = auth.indexOf('void publishKeyTransparencyEntry({', cursor);
    assert.ok(publishIndex > -1, `situs ${label} tidak ditemukan`);

    const writeIndex = auth.lastIndexOf('await prisma.', publishIndex);
    assert.ok(
      writeIndex > -1 && writeIndex < publishIndex,
      `${label}: penulisan log harus setelah tulisan DB`
    );
    assert.ok(auth.indexOf('res.', publishIndex) > publishIndex, `${label}: respons setelah penulisan`);

    cursor = publishIndex + 1;
  }
});

test('wiring: jalur yang menimpa Device.publicKey = 2 tertulis + 1 dikecualikan + 1 bukan penulisan', () => {
  const srcRoot = join(here, '..', 'src');
  const sources: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) sources.push(full);
    }
  };
  walk(srcRoot);

  const writePattern = /signingKeyV2: Buffer\.from\(/;
  const readSrc = (file: string) => readFileSync(join(srcRoot, file), 'utf8');
  const writers = sources
    .filter((file) => writePattern.test(readFileSync(file, 'utf8')))
    .map((file) => file.slice(srcRoot.length + 1).replace(/\\/g, '/'))
    .sort();

  assert.deepEqual(
    writers,
    ['routes/auth.ts'],
    'jalur baru yang menimpa kunci identitas: tentukan dulu status log-nya (docs/32 §32.7 poin 2)'
  );

  assert.match(
    readSrc('network/realtimeHandlers.ts'),
    /where: \{ pqPublicKey: Buffer\.from\(/,
    'realtimeHandlers hanya mencari device dengan kunci itu, bukan menimpanya'
  );

  for (const logged of ['routes/auth.ts', 'routes/keys.ts'] as const) {
    assert.match(readSrc(logged), /publishKeyTransparencyEntry\(|publishIdentityKeyChange\(/, `${logged} menulis log`);
  }

  assert.match(
    readSrc('routes/keys.ts'),
    /markPirSnapshotDirty\('prekey-bundle'\)/,
    'prekey bundle wajib menandai snapshot PIR basi',
  );
});

const KT_LIVE_WRITE =
  process.env.NYX_KT_LIVE_WRITE === '1' && Boolean(process.env.KT_V2_SERVER_URL);

test('live: penulisan nyata ke log KT v2 (opt-in NYX_KT_LIVE_WRITE=1)', { skip: !KT_LIVE_WRITE }, async () => {
  clearKtDedupeForTests();
  const usernameHash = new Uint8Array(32);
  for (let i = 0; i < 32; i++) usernameHash[i] = (i * 7 + Date.now() % 251) & 0xff;

  const result = await publishKeyTransparencyEntry(
    validInput({ usernameHash: Buffer.from(usernameHash).toString('base64url') })
  );

  assert.equal(result.ok, true, `penulisan KT gagal: ${result.reason ?? 'unknown'}`);
  assert.ok(result.treeSize !== null && result.treeSize >= 1n, 'ukuran pohon harus bertambah setelah update');
});
