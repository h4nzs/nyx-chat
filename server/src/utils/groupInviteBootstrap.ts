// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Retryable handoff for offline group invitees: the raw delivery token is
// sealed in Redis until TTL so a lost response or missing conversation row can
// retrieve the same token. Entries are keyed by a device-key claim tag so the
// claim route never resolves an account.
import {
  BUNDLE_V2_FIELD_LENGTHS,
  ML_DSA_65_SIGNATURE_BYTES,
  PQ_V2_DOMAINS,
  buildGroupInviteClaimMessage,
  deriveGroupInviteClaimTag
} from '@nyx/shared'
import { openAtRest, sealAtRest } from './atRestSecrets.js'
import { verifyMlDsaSignature } from './mlDsa.js'

export const GROUP_INVITE_BOOTSTRAP_TTL_SECONDS = 7 * 24 * 60 * 60
export const GROUP_INVITE_CLAIM_TAG_RE = /^[A-Za-z0-9_-]{43}$/

export interface GroupInviteRedis {
  get(key: string): Promise<string | null>
  set(key: string, value: string, options: { EX: number }): Promise<unknown>
  sAdd(key: string, member: string): Promise<unknown>
  expire(key: string, seconds: number): Promise<unknown>
  sMembers(key: string): Promise<string[]>
  sRem(key: string, member: string): Promise<unknown>
}

export interface GroupInviteBootstrap {
  conversationId: string
  deliveryToken: string
}

function setKey(claimTag: string): string {
  return `nyx:group_invite:${claimTag}`
}

function itemKey(claimTag: string, conversationId: string): string {
  return `${setKey(claimTag)}:${conversationId}`
}

export function verifyGroupInviteClaim(input: {
  claimTag: string
  signingKeyV2: string
  signature: string
}): boolean {
  if (!GROUP_INVITE_CLAIM_TAG_RE.test(input.claimTag)) return false
  const signingKey = Buffer.from(input.signingKeyV2, 'base64url')
  const signature = Buffer.from(input.signature, 'base64url')
  if (
    signingKey.length !== BUNDLE_V2_FIELD_LENGTHS.signingKeyV2 ||
    signature.length !== ML_DSA_65_SIGNATURE_BYTES
  ) {
    return false
  }
  if (deriveGroupInviteClaimTag(signingKey) !== input.claimTag) return false
  return verifyMlDsaSignature({
    signature,
    message: buildGroupInviteClaimMessage(input.claimTag),
    publicKey: signingKey,
    domain: PQ_V2_DOMAINS.INVITE_CLAIM
  })
}

export async function storeGroupInviteBootstrap(
  redis: GroupInviteRedis,
  input: { claimTag: string; conversationId: string; deliveryToken: string }
): Promise<void> {
  if (!GROUP_INVITE_CLAIM_TAG_RE.test(input.claimTag)) {
    throw new Error('INVALID_INVITE_CLAIM_TAG')
  }
  const sealed = await sealAtRest(
    JSON.stringify({
      conversationId: input.conversationId,
      deliveryToken: input.deliveryToken
    })
  )
  await redis.set(itemKey(input.claimTag, input.conversationId), sealed, {
    EX: GROUP_INVITE_BOOTSTRAP_TTL_SECONDS
  })
  await redis.sAdd(setKey(input.claimTag), input.conversationId)
  await redis.expire(setKey(input.claimTag), GROUP_INVITE_BOOTSTRAP_TTL_SECONDS)
}

export async function claimGroupInviteBootstraps(
  redis: GroupInviteRedis,
  claimTag: string
): Promise<GroupInviteBootstrap[]> {
  if (!GROUP_INVITE_CLAIM_TAG_RE.test(claimTag)) return []
  let conversationIds: string[]
  try {
    conversationIds = await redis.sMembers(setKey(claimTag))
  } catch {
    return []
  }
  const claimed: GroupInviteBootstrap[] = []
  for (const conversationId of conversationIds) {
    const key = itemKey(claimTag, conversationId)
    let raw: string | null = null
    try {
      raw = await redis.get(key)
    } catch {
      continue
    }
    if (!raw) {
      await redis.sRem(setKey(claimTag), conversationId).catch(() => {})
      continue
    }
    const opened = await openAtRest(raw).catch(() => null)
    if (!opened) continue
    try {
      const parsed = JSON.parse(opened) as {
        conversationId?: unknown
        deliveryToken?: unknown
      }
      if (
        typeof parsed.conversationId === 'string' &&
        typeof parsed.deliveryToken === 'string' &&
        parsed.conversationId === conversationId
      ) {
        claimed.push({
          conversationId: parsed.conversationId,
          deliveryToken: parsed.deliveryToken
        })
      }
    } catch {
      // A corrupted entry stays until TTL instead of dropping a possibly recoverable invite.
    }
  }
  return claimed
}
