// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { sha256 } from '@noble/hashes/sha2.js'
import { sealedSenderBytesToBase64Url } from './sealedSender.js'

// The claim tag is an opaque lookup handle derived from the device ML-DSA key.
// The client signs the tag with the same key, so knowing a public key is not
// enough to claim the pending invite bootstrap.
export const GROUP_INVITE_CLAIM_TAG_DOMAIN = 'NYX-GROUP-INVITE-CLAIM-TAG-V1'
export const GROUP_INVITE_CLAIM_MESSAGE_PREFIX = 'NYX-GROUP-INVITE-CLAIM-V1:'

const textEncoder = new TextEncoder()

export function deriveGroupInviteClaimTag(signingKeyV2: Uint8Array): string {
  const domain = textEncoder.encode(GROUP_INVITE_CLAIM_TAG_DOMAIN)
  const input = new Uint8Array(domain.length + signingKeyV2.length)
  input.set(domain, 0)
  input.set(signingKeyV2, domain.length)
  return sealedSenderBytesToBase64Url(sha256(input))
}

export function buildGroupInviteClaimMessage(claimTag: string): Uint8Array {
  return textEncoder.encode(`${GROUP_INVITE_CLAIM_MESSAGE_PREFIX}${claimTag}`)
}
