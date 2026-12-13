// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/43 §43.3.2] Group sender-key distribution envelope — v5 only.
 *
 *   [0x05][u8 uidLen][senderUserId(uidLen)][chainId(8)][u32 iter][CK(32)]
 *   [metadataKey(32)][senderKeyId(8)][signingKeyV2(1952)][signature(3309)]
 *
 * The envelope is sealed per device (`pq_box_seal_v2`), so only the target
 * device can open it — but sealing proves nothing about the author: anyone who
 * knows the recipient's device key can seal a payload for it. v5 therefore
 * carries the sender's account id and an ML-DSA-65 signature over the whole
 * unsigned prefix, bound to the conversation id:
 *
 *   digest = BLAKE2b-256("NYX-PQ-GROUP-ENVELOPE-V5" || u32be(convLen) ||
 *                        conversationId || unsignedPrefix)
 *
 * and the digest is signed with context `PQ_V2_DOMAINS.GROUP_ENVELOPE`.
 * The recipient verifies the signature against the sender's account keys
 * (prekey bundle) before binding a receiver state, which is what makes the
 * claimed pseudonym unforgeable. Legacy v2/v3/v4 envelopes carry no sender
 * proof and are rejected as a visible legacy format, never downgraded.
 *
 * `senderKeyId` is the 8-byte identifier of the sender's ML-DSA-65 public key
 * (`BLAKE2b-256("NYX-PQ-GROUP-V4" || signingKeyV2)[:8]`). The domain keeps the
 * `V4` name because message wrappers already use it as the group suite label;
 * it does not track the envelope version.
 */

import { blake2b } from '@noble/hashes/blake2.js';
import {
  ML_DSA_65_PUBLIC_KEY_BYTES,
  ML_DSA_65_SIGNATURE_BYTES,
  PQ_V2_DOMAINS,
} from './cryptoSuite.js';
import { mlDsaSign, mlDsaVerify } from './mlDsa.js';

export const GROUP_ENVELOPE_V5 = 0x05;
export const GROUP_CHAIN_ID_BYTES = 8;
export const GROUP_CHAIN_KEY_BYTES = 32;
export const GROUP_METADATA_KEY_BYTES = 32;
export const GROUP_SENDER_KEY_ID_BYTES = 8;
export const GROUP_SENDER_USER_ID_MAX_BYTES = 255;

/** Bytes of a v5 envelope on top of the sender user id: header, fields, signature. */
export const GROUP_ENVELOPE_V5_OVERHEAD_BYTES =
  2 + GROUP_CHAIN_ID_BYTES + 4 + GROUP_CHAIN_KEY_BYTES + GROUP_METADATA_KEY_BYTES +
  GROUP_SENDER_KEY_ID_BYTES + ML_DSA_65_PUBLIC_KEY_BYTES + ML_DSA_65_SIGNATURE_BYTES;

const OFFSET_UID_LENGTH = 1;
const OFFSET_SENDER_USER_ID = 2;

const SENDER_KEY_ID_DOMAIN = 'NYX-PQ-GROUP-V4';
const SIGNATURE_DOMAIN = 'NYX-PQ-GROUP-ENVELOPE-V5';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Envelope fields covered by the signature (everything except the signature). */
export interface GroupEnvelopeFields {
  /** Account id of the sender, signed so the pseudonym claim cannot be swapped. */
  senderUserId: string;
  chainId: Uint8Array;
  iteration: number;
  chainKey: Uint8Array;
  metadataKey: Uint8Array;
  senderKeyId: Uint8Array;
  signingKeyV2: Uint8Array;
}

export interface GroupEnvelope extends GroupEnvelopeFields {
  version: 5;
  signature: Uint8Array;
}

interface Layout {
  chainId: number;
  iteration: number;
  chainKey: number;
  metadataKey: number;
  senderKeyId: number;
  signingKeyV2: number;
  signature: number;
}

function layout(senderUserIdBytes: number): Layout {
  const chainId = OFFSET_SENDER_USER_ID + senderUserIdBytes;
  const iteration = chainId + GROUP_CHAIN_ID_BYTES;
  const chainKey = iteration + 4;
  const metadataKey = chainKey + GROUP_CHAIN_KEY_BYTES;
  const senderKeyId = metadataKey + GROUP_METADATA_KEY_BYTES;
  const signingKeyV2 = senderKeyId + GROUP_SENDER_KEY_ID_BYTES;
  return {
    chainId,
    iteration,
    chainKey,
    metadataKey,
    senderKeyId,
    signingKeyV2,
    signature: signingKeyV2 + ML_DSA_65_PUBLIC_KEY_BYTES,
  };
}

function assertLength(name: string, value: Uint8Array, expected: number): void {
  if (value.length !== expected) {
    throw new Error(`group envelope: invalid ${name} length (${value.length}, expected ${expected})`);
  }
}

function assertFields(envelope: GroupEnvelopeFields): Uint8Array {
  assertLength('chainId', envelope.chainId, GROUP_CHAIN_ID_BYTES);
  assertLength('chainKey', envelope.chainKey, GROUP_CHAIN_KEY_BYTES);
  assertLength('metadataKey', envelope.metadataKey, GROUP_METADATA_KEY_BYTES);
  assertLength('senderKeyId', envelope.senderKeyId, GROUP_SENDER_KEY_ID_BYTES);
  assertLength('signingKeyV2', envelope.signingKeyV2, ML_DSA_65_PUBLIC_KEY_BYTES);
  if (!Number.isInteger(envelope.iteration) || envelope.iteration < 0 || envelope.iteration > 0xffffffff) {
    throw new Error('group envelope: iteration outside u32');
  }
  if (!constantTimeEqual(deriveGroupSenderKeyId(envelope.signingKeyV2), envelope.senderKeyId)) {
    throw new Error('group envelope: senderKeyId does not match signingKeyV2');
  }
  const senderUserId = textEncoder.encode(envelope.senderUserId);
  if (senderUserId.length === 0 || senderUserId.length > GROUP_SENDER_USER_ID_MAX_BYTES) {
    throw new Error(`group envelope: invalid senderUserId length (${senderUserId.length})`);
  }
  return senderUserId;
}

/** 8-byte identifier of the sender's ML-DSA verification key (domain-separated). */
export function deriveGroupSenderKeyId(signingKeyV2: Uint8Array): Uint8Array {
  const domain = textEncoder.encode(SENDER_KEY_ID_DOMAIN);
  const input = new Uint8Array(domain.length + signingKeyV2.length);
  input.set(domain, 0);
  input.set(signingKeyV2, domain.length);
  return blake2b(input, { dkLen: 32 }).slice(0, GROUP_SENDER_KEY_ID_BYTES);
}

/** Digest signed by the sender: conversation id plus the unsigned envelope bytes. */
export function groupEnvelopeSigningDigest(conversationId: string, unsignedPrefix: Uint8Array): Uint8Array {
  const domain = textEncoder.encode(SIGNATURE_DOMAIN);
  const conversation = textEncoder.encode(conversationId);
  const input = new Uint8Array(domain.length + 4 + conversation.length + unsignedPrefix.length);
  let offset = 0;
  input.set(domain, offset);
  offset += domain.length;
  new DataView(input.buffer).setUint32(offset, conversation.length, false);
  offset += 4;
  input.set(conversation, offset);
  offset += conversation.length;
  input.set(unsignedPrefix, offset);
  return blake2b(input, { dkLen: 32 });
}

/** Serialize the signed prefix (header, sender user id and key material). */
export function packGroupEnvelopeUnsigned(envelope: GroupEnvelopeFields): Uint8Array {
  const senderUserId = assertFields(envelope);
  const offsets = layout(senderUserId.length);
  const out = new Uint8Array(offsets.signature);
  out[0] = GROUP_ENVELOPE_V5;
  out[OFFSET_UID_LENGTH] = senderUserId.length;
  out.set(senderUserId, OFFSET_SENDER_USER_ID);
  out.set(envelope.chainId, offsets.chainId);
  new DataView(out.buffer).setUint32(offsets.iteration, envelope.iteration, false);
  out.set(envelope.chainKey, offsets.chainKey);
  out.set(envelope.metadataKey, offsets.metadataKey);
  out.set(envelope.senderKeyId, offsets.senderKeyId);
  out.set(envelope.signingKeyV2, offsets.signingKeyV2);
  return out;
}

/** Serialize a complete envelope, signature included. */
export function packGroupEnvelope(envelope: GroupEnvelope): Uint8Array {
  if (envelope.version !== 5) {
    throw new Error(`group envelope: unsupported version ${String((envelope as { version?: unknown }).version)} — v5 only`);
  }
  assertLength('signature', envelope.signature, ML_DSA_65_SIGNATURE_BYTES);
  const unsigned = packGroupEnvelopeUnsigned(envelope);
  const out = new Uint8Array(unsigned.length + envelope.signature.length);
  out.set(unsigned, 0);
  out.set(envelope.signature, unsigned.length);
  return out;
}

/**
 * Sign the envelope with the sender's ML-DSA-65 key and return the packed v5
 * bytes. `signingSecretKey` must belong to `envelope.signingKeyV2`.
 */
export function signGroupEnvelope(
  envelope: GroupEnvelopeFields,
  conversationId: string,
  signingSecretKey: Uint8Array,
): Uint8Array {
  const unsigned = packGroupEnvelopeUnsigned(envelope);
  const signature = mlDsaSign(
    groupEnvelopeSigningDigest(conversationId, unsigned),
    signingSecretKey,
    PQ_V2_DOMAINS.GROUP_ENVELOPE,
  );
  const out = new Uint8Array(unsigned.length + signature.length);
  out.set(unsigned, 0);
  out.set(signature, unsigned.length);
  return out;
}

/**
 * Parse envelope v5. Throws on other versions/lengths so the caller can report
 * a legacy envelope visibly instead of silently losing group keys.
 */
export function parseGroupEnvelope(bytes: Uint8Array): GroupEnvelope {
  if (bytes.length === 0) throw new Error('group envelope: empty');
  const version = bytes[0];
  if (version !== GROUP_ENVELOPE_V5) {
    throw new Error(`group envelope: unsupported version 0x${(version ?? 0).toString(16)} — v5 only`);
  }
  if (bytes.length < OFFSET_SENDER_USER_ID + 1) {
    throw new Error('group envelope: truncated sender user id');
  }
  const senderUserIdBytes = bytes[OFFSET_UID_LENGTH] ?? 0;
  if (senderUserIdBytes === 0) {
    throw new Error('group envelope: missing sender user id');
  }
  const offsets = layout(senderUserIdBytes);
  const expected = offsets.signature + ML_DSA_65_SIGNATURE_BYTES;
  if (bytes.length !== expected) {
    throw new Error(`group envelope: invalid v5 length (${bytes.length}, expected ${expected})`);
  }

  return {
    version: 5,
    senderUserId: textDecoder.decode(bytes.slice(OFFSET_SENDER_USER_ID, offsets.chainId)),
    chainId: bytes.slice(offsets.chainId, offsets.iteration),
    iteration: new DataView(bytes.buffer, bytes.byteOffset + offsets.iteration, 4).getUint32(0, false),
    chainKey: bytes.slice(offsets.chainKey, offsets.metadataKey),
    metadataKey: bytes.slice(offsets.metadataKey, offsets.senderKeyId),
    senderKeyId: bytes.slice(offsets.senderKeyId, offsets.signingKeyV2),
    signingKeyV2: bytes.slice(offsets.signingKeyV2, offsets.signature),
    signature: bytes.slice(offsets.signature, expected),
  };
}

/**
 * Verify the sender signature over the envelope, bound to `conversationId`.
 * Returns false for any malformed field or an invalid signature; never throws.
 */
export function verifyGroupEnvelopeSignature(envelope: GroupEnvelope, conversationId: string): boolean {
  try {
    if (envelope.signature.length !== ML_DSA_65_SIGNATURE_BYTES) return false;
    const unsigned = packGroupEnvelopeUnsigned(envelope);
    return mlDsaVerify(
      envelope.signature,
      groupEnvelopeSigningDigest(conversationId, unsigned),
      envelope.signingKeyV2,
      PQ_V2_DOMAINS.GROUP_ENVELOPE,
    );
  } catch {
    return false;
  }
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}
