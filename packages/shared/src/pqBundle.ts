// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
// Canonical prekey bundle v2 message signed by ML-DSA-65. The client signs it
// and the server verifies it, so field order and encoding must be identical.
// Each field starts with a u32 BE length prefix, so a future key size change
// stays unambiguous. Domain separation lives in the ML-DSA context
// `PQ_V2_DOMAINS.BUNDLE`, not here.
import { ML_DSA_65_PUBLIC_KEY_BYTES, XWING_PUBLIC_KEY_BYTES } from './cryptoSuite.js';

export interface BundleV2SigningFields {
  pqIdentityKey: Uint8Array;
  pqSignedPreKey: Uint8Array;
  signingKeyV2: Uint8Array;
}

export const BUNDLE_V2_FIELD_LENGTHS = {
  pqIdentityKey: XWING_PUBLIC_KEY_BYTES,
  pqSignedPreKey: XWING_PUBLIC_KEY_BYTES,
  signingKeyV2: ML_DSA_65_PUBLIC_KEY_BYTES,
} as const;

function pushField(out: number[], bytes: Uint8Array): void {
  const len = bytes.length;
  out.push((len >>> 24) & 0xff, (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff);
  for (let i = 0; i < len; i += 1) out.push(bytes[i] ?? 0);
}

export function buildBundleV2Message(fields: BundleV2SigningFields): Uint8Array {
  const out: number[] = [];
  pushField(out, fields.pqIdentityKey);
  pushField(out, fields.pqSignedPreKey);
  pushField(out, fields.signingKeyV2);
  return Uint8Array.from(out);
}
