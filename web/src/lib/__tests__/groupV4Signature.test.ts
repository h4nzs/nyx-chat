// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { PQ_V2_DOMAINS, mlDsaKeygen, mlDsaSign, mlDsaVerify } from '@nyx/shared';

const SEED = new Uint8Array(32).fill(0x17);

function frame(n: number, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + body.length);
  new DataView(out.buffer).setUint32(0, n, false);
  out.set(body, 4);
  return out;
}

function nonceCiphertext(): Uint8Array {
  const nonce = new Uint8Array(24).fill(0x5a);
  const ct = new Uint8Array(32).fill(0x9c);
  const combined = new Uint8Array(nonce.length + ct.length);
  combined.set(nonce, 0);
  combined.set(ct, nonce.length);
  return combined;
}

describe('group v4 (ML-DSA-65) message signature framing', () => {
  it('signs and verifies with u32(n)||nonce||ct framing', () => {
    const { publicKey, secretKey } = mlDsaKeygen(SEED);
    const dataToSign = frame(0, nonceCiphertext());
    const signature = mlDsaSign(dataToSign, secretKey, PQ_V2_DOMAINS.GROUP);

    expect(mlDsaVerify(signature, dataToSign, publicKey, PQ_V2_DOMAINS.GROUP)).toBe(true);
  });

  it('rejects when the n value (counter) changes', () => {
    const { publicKey, secretKey } = mlDsaKeygen(SEED);
    const body = nonceCiphertext();
    const signature = mlDsaSign(frame(3, body), secretKey, PQ_V2_DOMAINS.GROUP);

    expect(mlDsaVerify(signature, frame(4, body), publicKey, PQ_V2_DOMAINS.GROUP)).toBe(false);
  });

  it('rejects when the ciphertext changes', () => {
    const { publicKey, secretKey } = mlDsaKeygen(SEED);
    const signature = mlDsaSign(frame(1, nonceCiphertext()), secretKey, PQ_V2_DOMAINS.GROUP);
    const tampered = nonceCiphertext();
    const last = tampered.length - 1;
    tampered[last] = (tampered[last] ?? 0) ^ 0xff;

    expect(mlDsaVerify(signature, frame(1, tampered), publicKey, PQ_V2_DOMAINS.GROUP)).toBe(false);
  });

  it('GROUP domain is separate from other domains', () => {
    const { publicKey, secretKey } = mlDsaKeygen(SEED);
    const data = frame(0, nonceCiphertext());
    const signature = mlDsaSign(data, secretKey, PQ_V2_DOMAINS.GROUP);

    expect(mlDsaVerify(signature, data, publicKey, PQ_V2_DOMAINS.HANDSHAKE)).toBe(false);
    expect(mlDsaVerify(signature, data, publicKey, PQ_V2_DOMAINS.BUNDLE)).toBe(false);
  });
});
