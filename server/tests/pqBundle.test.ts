// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildBundleV2Message,
  ML_DSA_65_LENGTHS,
  mlDsaKeygen,
  mlDsaSign,
  PQ_V2_DOMAINS,
  XWING_PUBLIC_KEY_BYTES
} from '@nyx/shared'
import { verifyMlDsaSignature } from '../src/utils/mlDsa.js'

const seed = new Uint8Array(32).fill(7)
const { publicKey, secretKey } = mlDsaKeygen(seed)

function fields() {
  return {
    pqIdentityKey: new Uint8Array(XWING_PUBLIC_KEY_BYTES).fill(2),
    pqSignedPreKey: new Uint8Array(XWING_PUBLIC_KEY_BYTES).fill(4),
    signingKeyV2: publicKey
  }
}

test('bundle v2: canonical message is deterministic and every field matters', () => {
  const a = buildBundleV2Message(fields())
  const b = buildBundleV2Message(fields())
  assert.deepEqual(a, b)

  const changed = fields()
  changed.pqIdentityKey = new Uint8Array(XWING_PUBLIC_KEY_BYTES).fill(9)
  assert.notDeepEqual(buildBundleV2Message(changed), a)
})

test('bundle v2: ML-DSA-65 signature verifies with the right domain', () => {
  const message = buildBundleV2Message(fields())
  const signature = mlDsaSign(message, secretKey, PQ_V2_DOMAINS.BUNDLE)
  assert.equal(signature.length, ML_DSA_65_LENGTHS.signature)
  assert.equal(
    verifyMlDsaSignature({ signature, message, publicKey, domain: PQ_V2_DOMAINS.BUNDLE }),
    true
  )
})

test('bundle v2: other domain / message / key rejected', () => {
  const message = buildBundleV2Message(fields())
  const signature = mlDsaSign(message, secretKey, PQ_V2_DOMAINS.BUNDLE)
  assert.equal(
    verifyMlDsaSignature({ signature, message, publicKey, domain: PQ_V2_DOMAINS.HANDSHAKE }),
    false
  )
  const otherMessage = buildBundleV2Message({
    ...fields(),
    pqSignedPreKey: new Uint8Array(XWING_PUBLIC_KEY_BYTES).fill(8)
  })
  assert.equal(
    verifyMlDsaSignature({
      signature,
      message: otherMessage,
      publicKey,
      domain: PQ_V2_DOMAINS.BUNDLE
    }),
    false
  )
  const otherKey = mlDsaKeygen(new Uint8Array(32).fill(8)).publicKey
  assert.equal(
    verifyMlDsaSignature({ signature, message, publicKey: otherKey, domain: PQ_V2_DOMAINS.BUNDLE }),
    false
  )
})

test('bundle v2: wrong signature length rejected immediately', () => {
  const message = buildBundleV2Message(fields())
  const signature = mlDsaSign(message, secretKey, PQ_V2_DOMAINS.BUNDLE)
  assert.equal(
    verifyMlDsaSignature({
      signature: signature.slice(0, 100),
      message,
      publicKey,
      domain: PQ_V2_DOMAINS.BUNDLE
    }),
    false
  )
})
