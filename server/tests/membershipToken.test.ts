// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { enrollMembershipToken, routingCandidates } from '../src/utils/routingIdentity.js'
import {
  deriveMailboxTagSeed,
  hashMailboxGrantForGrantToken
} from '../src/utils/mailboxCredential.js'
import { clearAtRestSecretCacheForTests } from '../src/utils/atRestSecrets.js'
import { hashGroupToken } from '../src/utils/groupTokens.js'

const TOKEN = 'A'.repeat(43)

async function withPepper<T>(pepper: string, fn: () => T | Promise<T>): Promise<T> {
  const prev = process.env.NYX_AT_REST_PEPPER
  process.env.NYX_AT_REST_PEPPER = pepper
  clearAtRestSecretCacheForTests()
  try {
    return await fn()
  } finally {
    if (prev === undefined) delete process.env.NYX_AT_REST_PEPPER
    else process.env.NYX_AT_REST_PEPPER = prev
    clearAtRestSecretCacheForTests()
  }
}

function makeDb(
  row: {
    id: string
    tokenEpoch: number
    tokenHash?: string
    mailboxGrantHash?: string | null
    mailboxTagSeed?: string | null
    conversation: { groupState: { conversationId: string } | null } | null
  } | null
) {
  const updates: Array<{
    id: string
    data: {
      tokenHash?: string
      expiresAt?: Date
      verifiedByTarget?: boolean
      mailboxGrantHash?: string | null
      mailboxTagSeed?: string | null
    }
  }> = []
  const lookups: Array<{ conversationId: string; userId: { in: string[] } }> = []
  const db = {
    userHiddenConversation: {
      async findFirst(args: { where: { conversationId: string; userId: { in: string[] } } }) {
        lookups.push({ conversationId: args.where.conversationId, userId: args.where.userId })
        return row
      },
      async update(args: {
        where: { id: string }
        data: {
          tokenHash?: string
          expiresAt?: Date
          verifiedByTarget?: boolean
          mailboxGrantHash?: string | null
          mailboxTagSeed?: string | null
        }
      }) {
        updates.push({ id: args.where.id, data: args.data })
        return {}
      }
    }
  }
  return { db, updates, lookups }
}

test('enrolls the hash of a member-minted token and keeps the epoch', async () => {
  await withPepper('p-membership-token', async () => {
    const { db, updates, lookups } = makeDb({
      id: 'membership-1',
      tokenEpoch: 4,
      conversation: { groupState: null }
    })

    const result = await enrollMembershipToken(db, {
      userId: 'u-a',
      conversationId: 'c1',
      token: TOKEN
    })

    assert.deepEqual(result, {
      tokenEpoch: 4,
      isGroup: false,
      verified: true,
      mailboxGrantHash: null,
      mailboxTagSeed: deriveMailboxTagSeed(TOKEN)
    })
    assert.equal(updates.length, 1)
    assert.equal(updates[0]!.id, 'membership-1')
    assert.equal(updates[0]!.data.tokenHash, hashGroupToken(TOKEN))
    assert.equal(updates[0]!.data.mailboxTagSeed, deriveMailboxTagSeed(TOKEN))
    assert.ok(updates[0]!.data.expiresAt instanceof Date)
    assert.ok(updates[0]!.data.expiresAt.getTime() > Date.now())

    const expectedCandidates = await routingCandidates('u-a')
    assert.deepEqual(lookups, [{ conversationId: 'c1', userId: { in: expectedCandidates } }])
  })
})

test('refuses to replace a creator-issued group token', async () => {
  await withPepper('p-membership-token', async () => {
    const { db, updates } = makeDb({
      id: 'membership-1',
      tokenEpoch: 4,
      tokenHash: hashGroupToken(TOKEN),
      conversation: { groupState: { conversationId: 'c1' } }
    })

    const result = await enrollMembershipToken(db, {
      userId: 'u-a',
      conversationId: 'group-1',
      token: 'B'.repeat(43)
    })

    assert.deepEqual(result, { tokenEpoch: 4, isGroup: true, verified: false })
    assert.equal(updates.length, 0, 'group token must stay creator-issued')
  })
})

test('proves a group member that enrolls the token it was given', async () => {
  await withPepper('p-membership-token', async () => {
    const { db, updates } = makeDb({
      id: 'membership-1',
      tokenEpoch: 4,
      tokenHash: hashGroupToken(TOKEN),
      conversation: { groupState: { conversationId: 'c1' } }
    })

    const result = await enrollMembershipToken(db, {
      userId: 'u-a',
      conversationId: 'group-1',
      token: TOKEN
    })

    assert.deepEqual(result, {
      tokenEpoch: 4,
      isGroup: true,
      verified: true,
      mailboxGrantHash: null,
      mailboxTagSeed: deriveMailboxTagSeed(TOKEN)
    })
    assert.deepEqual(
      updates,
      [
        {
          id: 'membership-1',
          data: {
            verifiedByTarget: true,
            mailboxTagSeed: deriveMailboxTagSeed(TOKEN)
          }
        }
      ],
      'only the proof flag and tag seed change; the token hash stays creator-issued'
    )
  })
})

test('group member rotation updates only the mailbox grant hash', async () => {
  await withPepper('p-membership-token', async () => {
    const { db, updates } = makeDb({
      id: 'membership-1',
      tokenEpoch: 4,
      tokenHash: hashGroupToken(TOKEN),
      conversation: { groupState: { conversationId: 'c1' } }
    })
    const ROTATED_GRANT = 'B'.repeat(43)
    const ROTATED_TAG_SEED = 'T'.repeat(43)

    const result = await enrollMembershipToken(db, {
      userId: 'u-a',
      conversationId: 'group-1',
      token: TOKEN,
      mailboxGrantToken: ROTATED_GRANT,
      mailboxTagToken: ROTATED_TAG_SEED
    })

    assert.deepEqual(result, {
      tokenEpoch: 4,
      isGroup: true,
      verified: true,
      mailboxGrantHash: hashMailboxGrantForGrantToken(ROTATED_GRANT),
      mailboxTagSeed: ROTATED_TAG_SEED
    })
    assert.deepEqual(
      updates,
      [
        {
          id: 'membership-1',
          data: {
            verifiedByTarget: true,
            mailboxGrantHash: hashMailboxGrantForGrantToken(ROTATED_GRANT),
            mailboxTagSeed: ROTATED_TAG_SEED
          }
        }
      ],
      'the creator-issued membership token hash stays unchanged'
    )
  })
})

test('refuses a caller without a membership row', async () => {
  await withPepper('p-membership-token', async () => {
    const { db, updates } = makeDb(null)

    const result = await enrollMembershipToken(db, {
      userId: 'u-stranger',
      conversationId: 'c1',
      token: TOKEN
    })

    assert.equal(result, null)
    assert.equal(updates.length, 0)
  })
})
