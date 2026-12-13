// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact admin@nyx-app.my.id.

import { buildKtLogEntry, publishKeyTransparencyEntry } from '../src/utils/keyTransparency.js';

const KT_V2_SERVER_URL = process.env.KT_V2_SERVER_URL ?? 'http://127.0.0.1:18088';
const ENTRY_COUNT = Number.parseInt(process.env.KT_DRILL_ENTRIES ?? '5', 10);
const KEY_VERSION = Number.parseInt(process.env.KT_DRILL_KEY_VERSION ?? '1', 10);
// The drill shifts these after a restore: reusing an index would rotate an existing key and lose the reference entry.
const INDEX_OFFSET = Number.parseInt(process.env.KT_DRILL_INDEX_OFFSET ?? '0', 10);
const UPDATED_AT_DAY = 20_145;

const shifted = (index: number) => index + INDEX_OFFSET;

const pqKey = (index: number) => new Uint8Array(1216).fill(0x22 + shifted(index));
// ML-DSA-65 (1952 B). Without it buildKtLogEntry throws KT_V2_SIGNING_KEY_INVALID and writes nothing.
const signingKeyV2 = (index: number) => new Uint8Array(1952).fill(0x55 + shifted(index));
// Must differ per entry, or every write after the first becomes a key rotation.
const usernameHash = (index: number) => new Uint8Array(32).fill(0x40 + shifted(index));

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

async function main(): Promise<void> {
  if (!Number.isInteger(ENTRY_COUNT) || ENTRY_COUNT < 1) {
    throw new Error(`KT_DRILL_ENTRIES tidak sah: ${process.env.KT_DRILL_ENTRIES}`);
  }
  if (!process.env.KT_V2_SERVER_URL) {
    // Fail hard: a drill that "passes" without writing proves nothing.
    throw new Error('KT_V2_SERVER_URL wajib diisi (drill menulis lewat jalur produksi)');
  }

  let firstHash: string | null = null;
  let firstValueHex: string | null = null;
  let treeSize = 0;

  for (let index = 0; index < ENTRY_COUNT; index += 1) {
    const result = await publishKeyTransparencyEntry({
      usernameHash: Buffer.from(usernameHash(index)).toString('base64url'),
      pqIdentityKey: pqKey(index),
      signingKeyV2: signingKeyV2(index),
      keyVersion: KEY_VERSION,
      updatedAtDay: UPDATED_AT_DAY,
    });
    if (!result.ok) {
      throw new Error(`penulisan entri ${index} gagal: ${result.skipped ?? result.reason ?? 'UNKNOWN'}`);
    }
    if (result.treeSize != null) treeSize = Number(result.treeSize);
    // Index 0 is the comparison entry before and after the restore.
    if (index === 0) {
      firstHash = Buffer.from(usernameHash(0)).toString('base64url');
      firstValueHex = hex(buildExpectedValue(index));
    }
    console.log(`DRILL_ENTRY index=${index} treeSize=${result.treeSize ?? '?'}`);
  }

  if (!firstHash || !firstValueHex) throw new Error('tidak ada entri yang tertulis');
  console.log(`DRILL_ENDPOINT=${KT_V2_SERVER_URL}`);
  console.log(`DRILL_FIRST_HASH=${firstHash}`);
  console.log(`DRILL_FIRST_VALUE=${firstValueHex}`);
  console.log(`DRILL_TREE_SIZE=${treeSize}`);
}

// Recomputed from the same input, not copied from the server response.
function buildExpectedValue(index: number): Uint8Array {
  return buildKtLogEntry({
    usernameHash: Buffer.from(usernameHash(index)).toString('base64url'),
    pqIdentityKey: pqKey(index),
    signingKeyV2: signingKeyV2(index),
    keyVersion: KEY_VERSION,
    updatedAtDay: UPDATED_AT_DAY,
  }).value;
}

main().catch((error: unknown) => {
  console.error('[kt-v2-drill-entries] gagal:', error);
  process.exitCode = 1;
});
