// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { describe, expect, it } from 'vitest';
import {
  GROUP_ENVELOPE_V5_OVERHEAD_BYTES,
  constantTimeEqual,
  deriveGroupSenderKeyId,
  groupEnvelopeSigningDigest,
  mlDsaKeygen,
  packGroupEnvelope,
  packGroupEnvelopeUnsigned,
  parseGroupEnvelope,
  signGroupEnvelope,
  verifyGroupEnvelopeSignature,
} from '@nyx/shared';

const senderUserId = 'user-0123456789abcdef';
const conversationId = 'conv-0123456789abcdef';
const chainId = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
const chainKey = new Uint8Array(32).fill(0xaa);
const metadataKey = new Uint8Array(32).fill(0xbb);
const signingV2 = mlDsaKeygen(new Uint8Array(32).fill(0x42));
const senderKeyId = deriveGroupSenderKeyId(signingV2.publicKey);

const fields = {
  senderUserId,
  chainId,
  iteration: 3,
  chainKey,
  metadataKey,
  senderKeyId,
  signingKeyV2: signingV2.publicKey,
};

const packSigned = (overrides: Partial<typeof fields> = {}, conversation = conversationId) =>
  signGroupEnvelope({ ...fields, ...overrides }, conversation, signingV2.secretKey);

const EXPECTED_BYTES = GROUP_ENVELOPE_V5_OVERHEAD_BYTES + senderUserId.length;

describe('group envelope v5', () => {
  it('round-trips a signed envelope with the documented layout', () => {
    const packed = packSigned();
    expect(packed.length).toBe(EXPECTED_BYTES);
    expect(packed[0]).toBe(0x05);
    expect(packed[1]).toBe(senderUserId.length);

    const parsed = parseGroupEnvelope(packed);
    expect(parsed.version).toBe(5);
    expect(parsed.senderUserId).toBe(senderUserId);
    expect(parsed.iteration).toBe(3);
    expect(parsed.chainId).toEqual(chainId);
    expect(parsed.chainKey).toEqual(chainKey);
    expect(parsed.metadataKey).toEqual(metadataKey);
    expect(parsed.senderKeyId).toEqual(senderKeyId);
    expect(parsed.signingKeyV2).toEqual(signingV2.publicKey);
    expect(parsed.signature.length).toBe(3309);
    expect(verifyGroupEnvelopeSignature(parsed, conversationId)).toBe(true);
    expect(packGroupEnvelope(parsed)).toEqual(packed);
  });

  it('accepts the u32 iteration boundary', () => {
    const parsed = parseGroupEnvelope(packSigned({ iteration: 0xdeadbeef }));
    expect(parsed.iteration).toBe(0xdeadbeef);
  });

  it('binds the signature to the conversation id', () => {
    const parsed = parseGroupEnvelope(packSigned());
    expect(verifyGroupEnvelopeSignature(parsed, 'other-conversation')).toBe(false);
  });

  it('binds the signature to the declared account and to every field', () => {
    const tampered = parseGroupEnvelope(packSigned());

    const otherAccount = { ...tampered, senderUserId: 'user-ffffffffffffffff' };
    expect(verifyGroupEnvelopeSignature(otherAccount, conversationId)).toBe(false);

    const otherChainKey = { ...tampered, chainKey: new Uint8Array(32).fill(0xac) };
    expect(verifyGroupEnvelopeSignature(otherChainKey, conversationId)).toBe(false);

    const otherIteration = { ...tampered, iteration: 4 };
    expect(verifyGroupEnvelopeSignature(otherIteration, conversationId)).toBe(false);

    const wrongSignature = { ...tampered, signature: new Uint8Array(3309).fill(1) };
    expect(verifyGroupEnvelopeSignature(wrongSignature, conversationId)).toBe(false);
  });

  it('rejects a signature made by another key', () => {
    const other = mlDsaKeygen(new Uint8Array(32).fill(0x43));
    const packed = signGroupEnvelope(
      { ...fields, signingKeyV2: other.publicKey, senderKeyId: deriveGroupSenderKeyId(other.publicKey) },
      conversationId,
      other.secretKey,
    );
    const parsed = parseGroupEnvelope(packed);
    expect(verifyGroupEnvelopeSignature(parsed, conversationId)).toBe(true);
    expect(verifyGroupEnvelopeSignature({ ...parsed, signingKeyV2: signingV2.publicKey }, conversationId)).toBe(false);
  });

  it('rejects legacy versions v2/v3/v4 — there is no second reader', () => {
    const packed = packSigned();
    for (const version of [0x02, 0x03, 0x04]) {
      const wrong = packed.slice();
      wrong[0] = version;
      expect(() => parseGroupEnvelope(wrong)).toThrow(/v5 only/);
    }
    expect(() => parseGroupEnvelope(new Uint8Array(0))).toThrow(/empty/);
  });

  it('rejects wrong lengths, including a v4 envelope and a prefix without signature', () => {
    const packed = packSigned();
    expect(() => parseGroupEnvelope(packed.slice(0, packed.length - 1))).toThrow(/invalid v5 length/);
    expect(() => parseGroupEnvelope(packed.slice(0, packed.length - 3309))).toThrow(/invalid v5 length/);
    expect(() => parseGroupEnvelope(new Uint8Array(2037))).toThrow(/v5 only/);
    expect(() => parseGroupEnvelope(new Uint8Array(85))).toThrow(/v5 only/);
  });

  it('rejects an empty sender account id', () => {
    expect(() => packGroupEnvelopeUnsigned({ ...fields, senderUserId: '' })).toThrow(/senderUserId/);
  });

  it('rejects malformed key material and mismatched senderKeyId', () => {
    expect(() => packGroupEnvelopeUnsigned({ ...fields, signingKeyV2: new Uint8Array(1951).fill(1) })).toThrow(/signingKeyV2/);
    expect(() => packGroupEnvelopeUnsigned({ ...fields, senderKeyId: new Uint8Array(7) })).toThrow(/senderKeyId/);
    expect(() =>
      packGroupEnvelopeUnsigned({
        ...fields,
        senderKeyId: deriveGroupSenderKeyId(new Uint8Array(1952).fill(9)),
      }),
    ).toThrow(/senderKeyId/);
    expect(() => packGroupEnvelope({ ...fields, version: 5, signature: new Uint8Array(3308) } as never)).toThrow(/signature/);
  });

  it('rejects iteration outside u32 and wrong field lengths', () => {
    expect(() => packGroupEnvelopeUnsigned({ ...fields, iteration: -1 })).toThrow(/u32/);
    expect(() => packGroupEnvelopeUnsigned({ ...fields, iteration: 0x1_0000_0000 })).toThrow(/u32/);
    expect(() => packGroupEnvelopeUnsigned({ ...fields, chainId: new Uint8Array(7) })).toThrow(/chainId/);
    expect(() => packGroupEnvelopeUnsigned({ ...fields, chainKey: new Uint8Array(31) })).toThrow(/chainKey/);
    expect(() => packGroupEnvelopeUnsigned({ ...fields, metadataKey: new Uint8Array(33) })).toThrow(/metadataKey/);
  });

  it('signing digest is conversation-bound and stable', () => {
    const unsigned = packGroupEnvelopeUnsigned(fields);
    expect(groupEnvelopeSigningDigest(conversationId, unsigned)).toEqual(
      groupEnvelopeSigningDigest(conversationId, unsigned),
    );
    expect(groupEnvelopeSigningDigest(conversationId, unsigned)).not.toEqual(
      groupEnvelopeSigningDigest('other-conversation', unsigned),
    );
  });

  it('deriveGroupSenderKeyId is deterministic, 8 bytes and domain-separated', () => {
    const a = new Uint8Array(1952).fill(0x11);
    const b = new Uint8Array(1952).fill(0x12);
    const idA1 = deriveGroupSenderKeyId(a);
    const idA2 = deriveGroupSenderKeyId(a);
    expect(idA1.length).toBe(8);
    expect(idA1).toEqual(idA2);
    expect(idA1).not.toEqual(deriveGroupSenderKeyId(b));
  });

  it('constantTimeEqual', () => {
    expect(constantTimeEqual(chainId, chainId.slice())).toBe(true);
    const other = chainId.slice();
    other[0] = 0xff;
    expect(constantTimeEqual(chainId, other)).toBe(false);
    expect(constantTimeEqual(chainId, chainId.slice(0, 4))).toBe(false);
  });
});
