// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'
import vectors from './fixtures/x3dhOracleVectors.json'
import type { BurnerDoubleRatchetState } from '../../workers/crypto.worker'
import { b64uToBytes, bytesToB64u, callWorker } from './helpers/workerHarness'

interface X3dhV2Vector {
  bob: { pqIdentityKey: { publicKey: string } }
}

const hostPqPk = b64uToBytes(
  (vectors.x3dhV2 as unknown as X3dhV2Vector[])[0]!.bob.pqIdentityKey.publicKey
)

function baseState(overrides: Partial<BurnerDoubleRatchetState>): BurnerDoubleRatchetState {
  const chainKey = new Uint8Array(32).fill(7)
  return {
    RK: bytesToB64u(chainKey),
    CKs: null,
    CKr: null,
    KEMs_pub: null,
    KEMs_priv: null,
    KEMr: null,
    savedCt: null,
    Ns: 0,
    Nr: 0,
    PN: 0,
    skippedKeys: {},
    ...overrides
  }
}

describe('burner ratchet padding', () => {
  it('pads to the 8 KB block and keeps a trailing U+0080 byte', async () => {
    const plaintext = new Uint8Array([0x68, 0x69, 0xc2, 0x80])
    const chainKeyB64 = bytesToB64u(new Uint8Array(32).fill(7))
    const encryptState = baseState({
      CKs: chainKeyB64,
      KEMs_pub: bytesToB64u(hostPqPk),
      savedCt: null
    })
    const encrypted = await callWorker<{
      state: BurnerDoubleRatchetState
      header: { kemPk: string; ct: string; n: number; pn: number }
      ciphertext: Uint8Array
    }>('burner_dr_encrypt', { state: encryptState, plaintext })

    expect((encrypted.ciphertext.length - 24 - 16) % 8152).toBe(0)

    const decryptState = baseState({ CKr: chainKeyB64 })
    const decrypted = await callWorker<{ state: BurnerDoubleRatchetState; plaintext: Uint8Array }>(
      'burner_dr_decrypt',
      {
        state: decryptState,
        header: encrypted.header,
        ciphertext: encrypted.ciphertext
      }
    )
    expect(Array.from(decrypted.plaintext)).toEqual(Array.from(plaintext))
  })
})
