// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { ML_DSA_65_PUBLIC_KEY_BYTES, XWING_PUBLIC_KEY_BYTES } from './cryptoSuite.js';

/**
 * [docs/43 §43.3.2] Hanya satu format nilai log: `nyx-kt-value-v2`
 * (ML-DSA-65 + SHA-256 index). Nilai hanya memuat identitas PQ — pass-19
 * mencabut identitas klasik terpisah dari skema, log, dan transkrip, jadi tidak
 * ada field X25519/Ed25519 yang ditulis maupun dibaca.
 */
export const KT_VALUE_VERSION_V2 = 2;

/**
 * `version(1) | keyVersion(1) | pqIdentityKey(1216) | signingKeyV2(1952) | day(4)`.
 */
export const KT_VALUE_V2_BYTES =
  1 + 1 + XWING_PUBLIC_KEY_BYTES + ML_DSA_65_PUBLIC_KEY_BYTES + 4;

export interface ParsedKtValue {
  version: typeof KT_VALUE_VERSION_V2;
  keyVersion: number;
  pqIdentityKey: Uint8Array;
  signingKeyV2: Uint8Array;
  updatedAtDay: number;
}

const OFFSET_PQ = 2;
const OFFSET_SIGN = OFFSET_PQ + XWING_PUBLIC_KEY_BYTES;
const OFFSET_DAY = OFFSET_SIGN + ML_DSA_65_PUBLIC_KEY_BYTES;

/**
 * Panjang **eksak** (bukan minimum): satu-satunya bentuk nilai yang sah adalah
 * 3.174 B. Dengan `>=`, nilai bergeser offset tetap \"berhasil\" di-parse dan
 * verdict KT menjadi acak — kegagalan yang menyamar sebagai bukti sah.
 */
export function parseKtValueBytes(value: Uint8Array): ParsedKtValue {
  if (value.length !== KT_VALUE_V2_BYTES) {
    throw new Error(
      `kt: panjang nilai log v2 tidak sah (${value.length}, harus ${KT_VALUE_V2_BYTES})`
    );
  }
  const version = value[0]!;
  if (version !== KT_VALUE_VERSION_V2) {
    throw new Error(`kt: versi nilai log tidak dikenal (${version}) — hanya v2`);
  }
  const keyVersion = value[1]!;
  const view = new DataView(value.buffer, value.byteOffset, value.byteLength);

  return {
    version: KT_VALUE_VERSION_V2,
    keyVersion,
    pqIdentityKey: value.subarray(OFFSET_PQ, OFFSET_SIGN).slice(),
    signingKeyV2: value.subarray(OFFSET_SIGN, OFFSET_DAY).slice(),
    updatedAtDay: view.getUint32(OFFSET_DAY, false),
  };
}

export function encodeKtValueV2(entry: {
  pqIdentityKey: Uint8Array;
  signingKeyV2: Uint8Array;
  keyVersion: number;
  updatedAtDay: number;
}): Uint8Array {
  if (entry.pqIdentityKey.length !== XWING_PUBLIC_KEY_BYTES) throw new Error('kt: pqIdentityKey tidak sah');
  if (entry.signingKeyV2.length !== ML_DSA_65_PUBLIC_KEY_BYTES) throw new Error('kt: signingKeyV2 tidak sah');

  const value = new Uint8Array(KT_VALUE_V2_BYTES);
  let offset = 0;
  value[offset++] = KT_VALUE_VERSION_V2;
  value[offset++] = entry.keyVersion & 0xff;
  value.set(entry.pqIdentityKey, offset);
  offset += XWING_PUBLIC_KEY_BYTES;
  value.set(entry.signingKeyV2, offset);
  offset += ML_DSA_65_PUBLIC_KEY_BYTES;
  new DataView(value.buffer).setUint32(offset, entry.updatedAtDay >>> 0, false);
  return value;
}
