// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * X3DH handshake v2: X-Wing only, plus an ML-DSA signature.
 *
 *   session secret = BLAKE2b-256( ss_id ‖ ss_spk [‖ ss_otpk] )
 *
 * Each `ss_*` is one X-Wing encapsulation: to the peer identity key, to its
 * signed prekey (this gives forward secrecy), and optionally to one one-time
 * prekey. With no DH left, the KEM math alone cannot tell who sent the
 * handshake, so the initiator signs the transcript with ML-DSA and the receiver
 * checks it with the initiator's `signingKeyV2`. The transcript binds both
 * identities and every ciphertext, so a signature cannot move to another
 * handshake. Both sides rebuild the transcript from the parsed ciphertexts, so
 * the signature field is never part of its own input.
 */

import {
  ML_DSA_65_PUBLIC_KEY_BYTES,
  ML_DSA_65_SIGNATURE_BYTES,
  XWING_CIPHERTEXT_BYTES,
  XWING_PUBLIC_KEY_BYTES,
} from './cryptoSuite.js';

/** NYX handshake magic byte ('N'), same as v1. */
export const HANDSHAKE_V2_MAGIC = 0x4e;
/** Wire version of v2 (X-Wing only plus ML-DSA). */
export const HANDSHAKE_V2_VERSION = 0x02;
/** Flag bit: the handshake carries an OTPK ciphertext. */
export const HANDSHAKE_V2_FLAG_OTPK = 0x01;

export const HANDSHAKE_V2_HEADER_BYTES = 4;
export const HANDSHAKE_V2_CT_BYTES = XWING_CIPHERTEXT_BYTES;

/** Minimum v2 length without OTPK: header + 2 ct + signature. */
export const HANDSHAKE_V2_MIN_BYTES =
  HANDSHAKE_V2_HEADER_BYTES + 2 * HANDSHAKE_V2_CT_BYTES + ML_DSA_65_SIGNATURE_BYTES;

function writeU32(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, value, false);
}

function concatLengthPrefixed(fields: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const field of fields) total += 4 + field.length;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const field of fields) {
    writeU32(view, offset, field.length);
    offset += 4;
    out.set(field, offset);
    offset += field.length;
  }
  return out;
}

export interface HandshakeV2Ciphertexts {
  ctId: Uint8Array;
  ctSpk: Uint8Array;
  ctOtpk?: Uint8Array;
}

export interface HandshakeV2Parsed extends HandshakeV2Ciphertexts {
  signature: Uint8Array;
}

function assertLength(name: string, value: Uint8Array, expected: number): void {
  if (value.length !== expected) {
    throw new Error(`x3dh v2: panjang ${name} tidak sah (${value.length}, harus ${expected})`);
  }
}

/** Wire v2: `[magic][version][flags][pad][ctId][ctSpk][ctOtpk?][signature]`. */
export function serializeHandshakeV2(input: HandshakeV2Ciphertexts & { signature: Uint8Array }): Uint8Array {
  assertLength('ctId', input.ctId, HANDSHAKE_V2_CT_BYTES);
  assertLength('ctSpk', input.ctSpk, HANDSHAKE_V2_CT_BYTES);
  if (input.ctOtpk) assertLength('ctOtpk', input.ctOtpk, HANDSHAKE_V2_CT_BYTES);
  assertLength('signature', input.signature, ML_DSA_65_SIGNATURE_BYTES);

  const hasOtpk = !!input.ctOtpk;
  const size =
    HANDSHAKE_V2_HEADER_BYTES +
    HANDSHAKE_V2_CT_BYTES * (hasOtpk ? 3 : 2) +
    ML_DSA_65_SIGNATURE_BYTES;
  const out = new Uint8Array(size);
  out[0] = HANDSHAKE_V2_MAGIC;
  out[1] = HANDSHAKE_V2_VERSION;
  out[2] = hasOtpk ? HANDSHAKE_V2_FLAG_OTPK : 0x00;
  out[3] = 0x00;
  let offset = HANDSHAKE_V2_HEADER_BYTES;
  out.set(input.ctId, offset);
  offset += HANDSHAKE_V2_CT_BYTES;
  out.set(input.ctSpk, offset);
  offset += HANDSHAKE_V2_CT_BYTES;
  if (input.ctOtpk) {
    out.set(input.ctOtpk, offset);
    offset += HANDSHAKE_V2_CT_BYTES;
  }
  out.set(input.signature, offset);
  return out;
}

/** Parse wire v2. Throws on a bad magic byte, version or length. */
export function deserializeHandshakeV2(buffer: Uint8Array): HandshakeV2Parsed {
  if (buffer.length < HANDSHAKE_V2_MIN_BYTES) {
    throw new Error('x3dh v2: buffer handshake terlalu pendek');
  }
  if (buffer[0] !== HANDSHAKE_V2_MAGIC) {
    throw new Error('x3dh v2: magic byte handshake tidak sah');
  }
  if (buffer[1] !== HANDSHAKE_V2_VERSION) {
    throw new Error('x3dh v2: versi handshake tidak didukung');
  }
  const hasOtpk = (buffer[2]! & HANDSHAKE_V2_FLAG_OTPK) !== 0;
  const expected =
    HANDSHAKE_V2_HEADER_BYTES +
    HANDSHAKE_V2_CT_BYTES * (hasOtpk ? 3 : 2) +
    ML_DSA_65_SIGNATURE_BYTES;
  if (buffer.length !== expected) {
    throw new Error(`x3dh v2: panjang handshake tidak sah (${buffer.length}, harus ${expected})`);
  }
  let offset = HANDSHAKE_V2_HEADER_BYTES;
  const ctId = buffer.slice(offset, offset + HANDSHAKE_V2_CT_BYTES);
  offset += HANDSHAKE_V2_CT_BYTES;
  const ctSpk = buffer.slice(offset, offset + HANDSHAKE_V2_CT_BYTES);
  offset += HANDSHAKE_V2_CT_BYTES;
  let ctOtpk: Uint8Array | undefined;
  if (hasOtpk) {
    ctOtpk = buffer.slice(offset, offset + HANDSHAKE_V2_CT_BYTES);
    offset += HANDSHAKE_V2_CT_BYTES;
  }
  const signature = buffer.slice(offset, offset + ML_DSA_65_SIGNATURE_BYTES);
  return { ctId, ctSpk, ctOtpk, signature };
}

/**
 * Transcript signed by the initiator and rebuilt by the receiver. It binds both
 * identities and every ciphertext; an absent OTPK is a zero-length field. The
 * ML-DSA domain comes from `context` at sign and verify time.
 */
export function buildHandshakeV2Transcript(input: {
  initiatorSigningKeyV2: Uint8Array;
  /** The responder X-Wing key that `ctId` targets, not any other key. */
  responderPqIdentityKey: Uint8Array;
  ctId: Uint8Array;
  ctSpk: Uint8Array;
  ctOtpk?: Uint8Array;
}): Uint8Array {
  assertLength('initiatorSigningKeyV2', input.initiatorSigningKeyV2, ML_DSA_65_PUBLIC_KEY_BYTES);
  assertLength('responderPqIdentityKey', input.responderPqIdentityKey, XWING_PUBLIC_KEY_BYTES);
  assertLength('ctId', input.ctId, HANDSHAKE_V2_CT_BYTES);
  assertLength('ctSpk', input.ctSpk, HANDSHAKE_V2_CT_BYTES);
  if (input.ctOtpk) assertLength('ctOtpk', input.ctOtpk, HANDSHAKE_V2_CT_BYTES);
  return concatLengthPrefixed([
    input.initiatorSigningKeyV2,
    input.responderPqIdentityKey,
    input.ctId,
    input.ctSpk,
    input.ctOtpk ?? new Uint8Array(0),
  ]);
}
