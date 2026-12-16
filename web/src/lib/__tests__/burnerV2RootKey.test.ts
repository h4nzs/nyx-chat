// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect } from 'vitest';
import { getSodium } from '../sodiumInitializer';

async function pqOnlyGuestRootKey(hostPqPk: Uint8Array) {
  const sodium = await getSodium();
  const pqResult = sodium.crypto_kem_xwing_enc(hostPqPk);
  const combined = new Uint8Array(pqResult.sharedSecret.length);
  combined.set(pqResult.sharedSecret, 0);
  const KDF = sodium.crypto_generichash(64, combined, null);
  return {
    RK: KDF.slice(0, 32),
    CKs: KDF.slice(32, 64),
    savedCt: pqResult.ciphertext,
  };
}

async function pqOnlyHostRootKey(hostPqSk: Uint8Array, ct: Uint8Array) {
  const sodium = await getSodium();
  const pqSharedSecret = sodium.crypto_kem_xwing_dec(ct, hostPqSk);
  const KDF = sodium.crypto_generichash(64, pqSharedSecret, null);
  return { RK: KDF.slice(0, 32), CKr: KDF.slice(32, 64) };
}

function toHex(u: Uint8Array): string {
  return Buffer.from(u).toString('hex');
}

describe('burner v2 — root key PQ-only', () => {
  it('guest (X-Wing enc) and host (X-Wing dec) derive the same RK/CK', async () => {
    const sodium = await getSodium();
    const hostKeypair = sodium.crypto_kem_xwing_keypair();

    const guest = await pqOnlyGuestRootKey(hostKeypair.publicKey);
    const host = await pqOnlyHostRootKey(hostKeypair.privateKey, guest.savedCt);

    expect(toHex(guest.RK)).toBe(toHex(host.RK));
    expect(toHex(guest.CKs)).toBe(toHex(host.CKr));
  });

  it('v2 RK differs from the v1 hybrid RK (X25519 || X-Wing) for the same X-Wing secret', async () => {
    const sodium = await getSodium();
    const hostKeypair = sodium.crypto_kem_xwing_keypair();

    const guest = await pqOnlyGuestRootKey(hostKeypair.publicKey);

    const pqSharedSecret = sodium.crypto_kem_xwing_dec(guest.savedCt, hostKeypair.privateKey);
    const classicalShared = sodium.randombytes_buf(32);
    const hybridSecret = new Uint8Array(classicalShared.length + pqSharedSecret.length);
    hybridSecret.set(classicalShared, 0);
    hybridSecret.set(pqSharedSecret, classicalShared.length);
    const hybridKDF = sodium.crypto_generichash(64, hybridSecret, null);

    expect(toHex(hybridKDF.slice(0, 32))).not.toBe(toHex(guest.RK));
  });
});
