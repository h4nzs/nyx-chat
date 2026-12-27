// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { ML_DSA_65_PUBLIC_KEY_BYTES } from '@nyx/shared'
import { getSodium } from '@lib/sodiumInitializer'

export interface PeerSecurityInfo {
  pqPublicKey?: string
  signingKeyV2?: string | null
}

async function concat(parts: Uint8Array[]): Promise<Uint8Array> {
  const total = parts.reduce((acc, p) => acc + p.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

export async function computeSafetyNumberParts(
  myPqIdentityKey: Uint8Array,
  mySigningV2Key: Uint8Array,
  peer: PeerSecurityInfo
) {
  const sodium = await getSodium()

  if (!peer.pqPublicKey || !peer.signingKeyV2) {
    throw new Error('Peer has not uploaded full PQ keys yet')
  }

  const theirPqIdentityKey = sodium.from_base64(
    peer.pqPublicKey,
    sodium.base64_variants.URLSAFE_NO_PADDING
  )
  const theirSigningV2Key = sodium.from_base64(
    peer.signingKeyV2,
    sodium.base64_variants.URLSAFE_NO_PADDING
  )

  if (myPqIdentityKey.length !== sodium.crypto_kem_xwing_PUBLICKEYBYTES) {
    throw new Error(`Invalid myPqIdentityKey length: ${myPqIdentityKey.length}`)
  }
  if (mySigningV2Key.length !== ML_DSA_65_PUBLIC_KEY_BYTES) {
    throw new Error(`Invalid mySigningV2Key length: ${mySigningV2Key.length}`)
  }
  if (theirPqIdentityKey.length !== sodium.crypto_kem_xwing_PUBLICKEYBYTES) {
    throw new Error(`Invalid peer pqPublicKey length: ${theirPqIdentityKey.length}`)
  }
  if (theirSigningV2Key.length !== ML_DSA_65_PUBLIC_KEY_BYTES) {
    throw new Error(`Invalid peer signingKeyV2 length: ${theirSigningV2Key.length}`)
  }

  return {
    myPublicKeyCombined: await concat([myPqIdentityKey, mySigningV2Key]),
    theirPublicKeyCombined: await concat([theirPqIdentityKey, theirSigningV2Key])
  }
}
