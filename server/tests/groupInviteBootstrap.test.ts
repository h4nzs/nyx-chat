// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  PQ_V2_DOMAINS,
  buildGroupInviteClaimMessage,
  deriveGroupInviteClaimTag,
  mlDsaKeygen,
  mlDsaSign
} from '@nyx/shared'

import {
  GROUP_INVITE_BOOTSTRAP_TTL_SECONDS,
  claimGroupInviteBootstraps,
  storeGroupInviteBootstrap,
  verifyGroupInviteClaim,
  type GroupInviteRedis
} from '../src/utils/groupInviteBootstrap.js'

function fakeRedis() {
  const strings = new Map<string, string>()
  const sets = new Map<string, Set<string>>()
  const ttl = new Map<string, number>()
  const redis: GroupInviteRedis = {
    async get(key) {
      return strings.get(key) ?? null
    },
    async set(key, value, options) {
      strings.set(key, value)
      ttl.set(key, options.EX)
      return 'OK'
    },
    async sAdd(key, member) {
      const set = sets.get(key) ?? new Set<string>()
      set.add(member)
      sets.set(key, set)
      return 1
    },
    async expire(key, seconds) {
      ttl.set(key, seconds)
      return 1
    },
    async sMembers(key) {
      return [...(sets.get(key) ?? [])]
    },
    async sRem(key, member) {
      return (sets.get(key)?.delete(member) ? 1 : 0) as number
    }
  }
  return { redis, strings, ttl }
}

function deviceProof(seedByte: number) {
  const { publicKey, secretKey } = mlDsaKeygen(new Uint8Array(32).fill(seedByte))
  const claimTag = deriveGroupInviteClaimTag(publicKey)
  const signature = mlDsaSign(
    buildGroupInviteClaimMessage(claimTag),
    secretKey,
    PQ_V2_DOMAINS.INVITE_CLAIM
  )
  return {
    claimTag,
    signingKeyV2: Buffer.from(publicKey).toString('base64url'),
    signature: Buffer.from(signature).toString('base64url')
  }
}

test('group invite bootstrap: sealed at rest and stays claimable for its TTL', async () => {
  const { redis, strings, ttl } = fakeRedis()
  const { claimTag } = deviceProof(1)
  const rawToken = 'T'.repeat(43)
  await storeGroupInviteBootstrap(redis, {
    claimTag,
    conversationId: 'conv-1',
    deliveryToken: rawToken
  })

  const stored = [...strings.values()][0]!
  assert.equal(stored.includes(rawToken), false, 'raw delivery token must not be stored in Redis')
  assert.equal(ttl.get(`nyx:group_invite:${claimTag}`), GROUP_INVITE_BOOTSTRAP_TTL_SECONDS)
  assert.equal(ttl.get(`nyx:group_invite:${claimTag}:conv-1`), GROUP_INVITE_BOOTSTRAP_TTL_SECONDS)

  const claimed = await claimGroupInviteBootstraps(redis, claimTag)
  assert.deepEqual(claimed, [{ conversationId: 'conv-1', deliveryToken: rawToken }])
  assert.equal(strings.size, 1, 'claim must not delete the sealed bootstrap')
  assert.deepEqual(await claimGroupInviteBootstraps(redis, claimTag), claimed)
})

test('group invite bootstrap: missing conversation fetch or lost response does not lose the invite', async () => {
  const { redis, strings } = fakeRedis()
  const { claimTag } = deviceProof(2)
  const rawToken = 'R'.repeat(43)
  await storeGroupInviteBootstrap(redis, {
    claimTag,
    conversationId: 'conv-missing',
    deliveryToken: rawToken
  })

  // The route drops bootstraps whose conversation row is not fetched yet; a retry must see it again.
  const first = await claimGroupInviteBootstraps(redis, claimTag)
  assert.deepEqual(first, [{ conversationId: 'conv-missing', deliveryToken: rawToken }])
  const retry = await claimGroupInviteBootstraps(redis, claimTag)
  assert.deepEqual(retry, first)
  assert.equal(strings.size, 1)
})

test('group invite bootstrap: another device cannot claim the invite', async () => {
  const { redis } = fakeRedis()
  const invitee = deviceProof(1)
  const other = deviceProof(3)
  await storeGroupInviteBootstrap(redis, {
    claimTag: invitee.claimTag,
    conversationId: 'conv-1',
    deliveryToken: 'T'.repeat(43)
  })
  assert.deepEqual(await claimGroupInviteBootstraps(redis, other.claimTag), [])
})

test('group invite claim: a device key proof is accepted and forged proofs are rejected', () => {
  const proof = deviceProof(4)
  assert.equal(verifyGroupInviteClaim(proof), true)

  const other = deviceProof(5)
  assert.equal(
    verifyGroupInviteClaim({ ...proof, signature: other.signature }),
    false,
    'signature from another device key must not claim this tag'
  )
  assert.equal(
    verifyGroupInviteClaim({ ...proof, claimTag: other.claimTag }),
    false,
    'tag must match the signing key'
  )
  assert.equal(verifyGroupInviteClaim({ ...proof, signingKeyV2: 'not-a-key' }), false)
})
