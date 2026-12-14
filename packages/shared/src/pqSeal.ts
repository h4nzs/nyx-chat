// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * `pq_box_seal` v2: an X-Wing-only sealed box, `[magic 4][X-Wing ct 1120]
 * [nonce 24][ct]`. v1 also carried a classical X25519 ephemeral key; v2 drops
 * it, so the secret is one X-Wing encapsulation to the receiver PQ key.
 *
 * The 4-byte magic lets a receiver tell v2 from v1 without guessing a length,
 * because v1 starts with an ephemeral public key of any value. A v1 key that
 * happens to start with the magic has a 2^-32 chance, and the detection path
 * still checks the minimum length before it picks v2.
 */

import { XWING_CIPHERTEXT_BYTES } from './cryptoSuite.js';

/** v2 magic: ASCII "NYS2". */
export const PQ_SEAL_V2_MAGIC = 0x4e595332;
export const PQ_SEAL_V2_HEADER_BYTES = 4;
export const PQ_SEAL_V2_CT_BYTES = XWING_CIPHERTEXT_BYTES;
export const PQ_SEAL_V2_NONCE_BYTES = 24;
/** Poly1305 tag of IETF XChaCha20-Poly1305. */
export const PQ_SEAL_V2_TAG_BYTES = 16;
export const PQ_SEAL_V2_MIN_BYTES =
  PQ_SEAL_V2_HEADER_BYTES + PQ_SEAL_V2_CT_BYTES + PQ_SEAL_V2_NONCE_BYTES + PQ_SEAL_V2_TAG_BYTES;

export interface PqSealV2Parts {
  ciphertext: Uint8Array;
  nonce: Uint8Array;
  sealed: Uint8Array;
}

function assertLength(name: string, value: Uint8Array, expected: number): void {
  if (value.length !== expected) {
    throw new Error(`pq_seal v2: panjang ${name} tidak sah (${value.length}, harus ${expected})`);
  }
}

/** v2 envelope: `[magic][ct][nonce][sealed]`. */
export function serializePqSealV2(parts: PqSealV2Parts): Uint8Array {
  assertLength('ciphertext', parts.ciphertext, PQ_SEAL_V2_CT_BYTES);
  assertLength('nonce', parts.nonce, PQ_SEAL_V2_NONCE_BYTES);
  if (parts.sealed.length < PQ_SEAL_V2_TAG_BYTES) {
    throw new Error('pq_seal v2: ciphertext ter-seal terlalu pendek');
  }
  const out = new Uint8Array(PQ_SEAL_V2_HEADER_BYTES + parts.ciphertext.length + parts.nonce.length + parts.sealed.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, PQ_SEAL_V2_MAGIC, false);
  let offset = PQ_SEAL_V2_HEADER_BYTES;
  out.set(parts.ciphertext, offset);
  offset += parts.ciphertext.length;
  out.set(parts.nonce, offset);
  offset += parts.nonce.length;
  out.set(parts.sealed, offset);
  return out;
}

/**
 * Does the buffer look like a v2 envelope (magic plus minimum length)? This only
 * filters; a real parse failure still comes from `deserializePqSealV2`.
 */
export function isPqSealV2(buffer: Uint8Array): boolean {
  if (buffer.length < PQ_SEAL_V2_MIN_BYTES) return false;
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  return view.getUint32(0, false) === PQ_SEAL_V2_MAGIC;
}

/** Parse a v2 envelope; throws on a bad magic or length. */
export function deserializePqSealV2(buffer: Uint8Array): PqSealV2Parts {
  if (buffer.length < PQ_SEAL_V2_MIN_BYTES) {
    throw new Error('pq_seal v2: envelope terlalu pendek');
  }
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (view.getUint32(0, false) !== PQ_SEAL_V2_MAGIC) {
    throw new Error('pq_seal v2: magic envelope tidak sah');
  }
  let offset = PQ_SEAL_V2_HEADER_BYTES;
  const ciphertext = buffer.slice(offset, offset + PQ_SEAL_V2_CT_BYTES);
  offset += PQ_SEAL_V2_CT_BYTES;
  const nonce = buffer.slice(offset, offset + PQ_SEAL_V2_NONCE_BYTES);
  offset += PQ_SEAL_V2_NONCE_BYTES;
  const sealed = buffer.slice(offset);
  return { ciphertext, nonce, sealed };
}
