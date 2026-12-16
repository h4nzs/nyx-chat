// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'
import vectors from './fixtures/x3dhOracleVectors.json'
import { kdfChain } from '../../workers/crypto.worker'
import { b64uToBytes, callWorker, toHex } from './helpers/workerHarness'

interface KeyPairJson {
  publicKey: string
  privateKey: string
}

interface X3dhV2Vector {
  name: string
  note: string
  aliceSigningV2PublicKey: string
  bob: {
    pqIdentityKey: KeyPairJson
    pqSignedPreKey: KeyPairJson
    otpkPq?: KeyPairJson
  }
  initiatorCiphertexts: string
  sessionKey: string
}

const x3dhV2Vectors = vectors.x3dhV2 as unknown as X3dhV2Vector[]

async function recipientV2SessionKey(
  vector: X3dhV2Vector,
  overrides?: { blob?: Uint8Array; signingKeyV2?: Uint8Array; pqIdentityKey?: Uint8Array }
) {
  const payload: Record<string, unknown> = {
    myPqIdentityKey: {
      publicKey: overrides?.pqIdentityKey ?? b64uToBytes(vector.bob.pqIdentityKey.publicKey),
      privateKey: b64uToBytes(vector.bob.pqIdentityKey.privateKey)
    },
    myPqSignedPreKey: {
      publicKey: b64uToBytes(vector.bob.pqSignedPreKey.publicKey),
      privateKey: b64uToBytes(vector.bob.pqSignedPreKey.privateKey)
    },
    theirSigningKeyV2: overrides?.signingKeyV2 ?? b64uToBytes(vector.aliceSigningV2PublicKey),
    initiatorCiphertexts: overrides?.blob ?? b64uToBytes(vector.initiatorCiphertexts)
  }
  if (vector.bob.otpkPq) {
    payload.myPqOneTimePreKey = b64uToBytes(vector.bob.otpkPq.privateKey)
  }
  return callWorker<Uint8Array>('x3dh_v2_recipient', payload)
}

describe('cross-implementation oracle — X3DH v2 (pure X-Wing + ML-DSA-65)', () => {
  it('vectors include two cases (with & without One-Time Pre-Key)', () => {
    expect(x3dhV2Vectors.map((v) => v.name)).toEqual(['x3dh-v2-plain', 'x3dh-v2-with-otpk'])
  })

  for (const vector of x3dhV2Vectors) {
    it(`${vector.name}: sessionKey + oracle signature accepted by NYX`, async () => {
      const nyx = await recipientV2SessionKey(vector)
      expect(nyx.length).toBe(32)
      expect(toHex(nyx)).toBe(toHex(b64uToBytes(vector.sessionKey)))
    })
  }

  it('negative control: another ML-DSA verification key → signature rejected', async () => {
    const [plain, withOtpk] = [x3dhV2Vectors[0]!, x3dhV2Vectors[1]!]
    await expect(
      recipientV2SessionKey(plain, { signingKeyV2: b64uToBytes(withOtpk.aliceSigningV2PublicKey) })
    ).rejects.toThrow(/initiator signature/i)
  })

  it('negative control: ciphertext changed → transcript signature rejected', async () => {
    const vector = x3dhV2Vectors[0]!
    const blob = b64uToBytes(vector.initiatorCiphertexts)
    blob[4] = blob[4]! ^ 0x01
    await expect(recipientV2SessionKey(vector, { blob })).rejects.toThrow(/initiator signature/i)
  })

  it('negative control: another recipient PQ identity → signature rejected', async () => {
    const vector = x3dhV2Vectors[0]!
    await expect(
      recipientV2SessionKey(vector, { pqIdentityKey: new Uint8Array(1216).fill(0x5a) })
    ).rejects.toThrow(/initiator signature/i)
  })

  it('OTPK blob without a local OTPK key → FAILS hard', async () => {
    const vector = x3dhV2Vectors[1]!
    const { otpkPq: _otpkPq, ...bobWithoutOtpk } = vector.bob
    await expect(recipientV2SessionKey({ ...vector, bob: bobWithoutOtpk })).rejects.toThrow(/OTPK/i)
  })
})

describe('cross-implementation oracle — kdfChain (keyed BLAKE2b)', () => {
  const chainVectors = vectors.kdfChain as unknown as {
    chainKey: string
    messageKey: string
    newChainKey: string
  }[]

  it('vectors include a 4-step chain', () => {
    expect(chainVectors.length).toBe(4)
  })

  it('each step matches the oracle (messageKey + next chainKey)', async () => {
    for (const [index, vector] of chainVectors.entries()) {
      const [nextChainKey, messageKey] = await kdfChain(b64uToBytes(vector.chainKey))
      expect(toHex(messageKey), `messageKey step ${index}`).toBe(
        toHex(b64uToBytes(vector.messageKey))
      )
      expect(toHex(nextChainKey), `chainKey step ${index}`).toBe(
        toHex(b64uToBytes(vector.newChainKey))
      )
    }
  })

  it("the chain really continues (step 2 uses step 1's output)", async () => {
    const [first, second] = chainVectors
    const [nextChainKey] = await kdfChain(b64uToBytes(first!.chainKey))
    expect(toHex(nextChainKey)).toBe(
      first!.newChainKey === second!.chainKey
        ? toHex(b64uToBytes(second!.chainKey))
        : toHex(nextChainKey)
    )
    expect(second!.chainKey).toBe(first!.newChainKey)
  })
})
