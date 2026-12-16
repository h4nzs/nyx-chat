// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'
import { PQ_V2_DOMAINS, mlDsaKeygen, mlDsaSign, mlDsaVerify } from '@nyx/shared'

const SEED = new Uint8Array(32).fill(0x2b)

function recoveryMessage(identifier = 'userhash', timestamp = 1_700_000_000_000): Uint8Array {
  const messageString = `${identifier}:${timestamp}:nonce-abc:NewPassword123:enc-priv:pub-enc:pub-pq:pub-sign`
  return new TextEncoder().encode(messageString)
}

describe('recovery v2 (ML-DSA-65) signature contract', () => {
  it('signs and verifies the recovery messageString', () => {
    const { publicKey, secretKey } = mlDsaKeygen(SEED)
    const message = recoveryMessage()
    const signature = mlDsaSign(message, secretKey, PQ_V2_DOMAINS.RECOVERY)

    expect(mlDsaVerify(signature, message, publicKey, PQ_V2_DOMAINS.RECOVERY)).toBe(true)
  })

  it('rejects the signature when one payload field changes', () => {
    const { publicKey, secretKey } = mlDsaKeygen(SEED)
    const signature = mlDsaSign(recoveryMessage(), secretKey, PQ_V2_DOMAINS.RECOVERY)

    expect(
      mlDsaVerify(signature, recoveryMessage('userhash-lain'), publicKey, PQ_V2_DOMAINS.RECOVERY)
    ).toBe(false)
    expect(
      mlDsaVerify(
        signature,
        recoveryMessage('userhash', 1_700_000_000_001),
        publicKey,
        PQ_V2_DOMAINS.RECOVERY
      )
    ).toBe(false)
  })

  it('domain separation: another context does not verify the recovery signature', () => {
    const { publicKey, secretKey } = mlDsaKeygen(SEED)
    const message = recoveryMessage()
    const signature = mlDsaSign(message, secretKey, PQ_V2_DOMAINS.RECOVERY)

    expect(mlDsaVerify(signature, message, publicKey, PQ_V2_DOMAINS.BUNDLE)).toBe(false)
    expect(mlDsaVerify(signature, message, publicKey)).toBe(false)
  })

  it('deterministic recovery key: the same seed produces the same verification key', () => {
    const first = mlDsaKeygen(SEED)
    const second = mlDsaKeygen(SEED)
    expect(Buffer.from(first.publicKey).equals(Buffer.from(second.publicKey))).toBe(true)
  })
})
