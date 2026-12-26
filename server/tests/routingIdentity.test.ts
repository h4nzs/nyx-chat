// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import { conversationScopedTag, openAtRest } from '../src/utils/atRestSecrets.js'
import {
  deleteMembership,
  findMembership,
  purgeSealedUserRows,
  removeMembershipAndNotify,
  resolveRoutingUser,
  revokeConversationTokens,
  routingCandidates,
  routingIdentity,
  upsertMembership,
  upsertMemberships,
  type MembershipBatchPrisma,
  type MembershipPrisma,
  type SealedOwnedRowsPrisma
} from '../src/utils/routingIdentity.js'
import { hashGroupToken } from '../src/utils/groupTokens.js'
import {
  deriveExpectedMailboxTag,
  deriveMailboxTagSeed,
  retainedHandleEpochs
} from '../src/utils/mailboxCredential.js'

const TOKEN_1 = 'A'.repeat(43)
const TOKEN_2 = 'B'.repeat(43)

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (p: string) => readFileSync(path.join(here, p), 'utf8')

type UhcRow = {
  id: string
  userId: string | null
  conversationId: string
  tokenHash: string
  tokenEpoch: number
  readerTag?: string
  mailboxGrantHash?: string | null
  mailboxTagSeed?: string | null
  expiresAt: Date
}

function makeFake(rows: UhcRow[] = []): {
  prisma: MembershipBatchPrisma
  rows: UhcRow[]
  log: string[]
} {
  const log: string[] = []
  const prisma: MembershipBatchPrisma = {
    userHiddenConversation: {
      findFirst: async ({ where }) => {
        log.push('findFirst')
        const conversationId = (where.conversationId as string | undefined) ?? undefined
        const userIdFilter = where.userId as { in?: string[] } | undefined
        const candidates = userIdFilter?.in ?? []
        const found = rows.find(
          (r) =>
            (conversationId === undefined || r.conversationId === conversationId) &&
            r.userId !== null &&
            candidates.includes(r.userId)
        )
        return found ? { id: found.id, tokenHash: found.tokenHash } : null
      },
      update: async ({ where, data }) => {
        log.push('update')
        const row = rows.find((r) => r.id === where.id)
        if (row) {
          if (data.tokenHash !== undefined) row.tokenHash = data.tokenHash as string
          if (data.tokenEpoch !== undefined) row.tokenEpoch = data.tokenEpoch as number
          if (data.expiresAt !== undefined) row.expiresAt = data.expiresAt as Date
          if (data.mailboxGrantHash !== undefined)
            row.mailboxGrantHash = data.mailboxGrantHash as string | null
        }
        return row
      },
      create: async ({ data }) => {
        log.push('create')
        const row: UhcRow = { id: `row-${rows.length + 1}`, ...data }
        rows.push(row)
        return row
      },
      deleteMany: async ({ where }) => {
        log.push('deleteMany')
        const conversationId = where.conversationId as string | undefined
        const candidates = (where.userId as { in?: string[] } | undefined)?.in ?? []
        const before = rows.length
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          const r = rows[i]!
          if (
            r.conversationId === conversationId &&
            r.userId !== null &&
            candidates.includes(r.userId)
          ) {
            rows.splice(i, 1)
          }
        }
        return { count: before - rows.length }
      },
      findMany: async ({ where }) => {
        log.push('findMany')
        const conversationId = where.conversationId as string | undefined
        const candidates = (where.userId as { in?: string[] } | undefined)?.in ?? []
        return rows
          .filter(
            (row) =>
              (conversationId === undefined || row.conversationId === conversationId) &&
              row.userId !== null &&
              candidates.includes(row.userId)
          )
          .map((row) => ({
            id: row.id,
            userId: row.userId,
            tokenHash: row.tokenHash,
            mailboxGrantHash: row.mailboxGrantHash ?? null,
            mailboxTagSeed: row.mailboxTagSeed ?? null
          }))
      },
      createMany: async ({ data }) => {
        log.push('createMany')
        for (const row of data) rows.push({ id: `row-${rows.length + 1}`, ...row })
        return { count: data.length }
      },
      updateMany: async ({ where, data }) => {
        log.push('updateMany')
        let count = 0
        for (const row of rows) {
          if (where.id?.in && !where.id.in.includes(row.id)) continue
          if (where.userId?.in && (row.userId === null || !where.userId.in.includes(row.userId)))
            continue
          if (data.expiresAt !== undefined) row.expiresAt = data.expiresAt as Date
          if (data.mailboxGrantHash !== undefined) {
            row.mailboxGrantHash = data.mailboxGrantHash as string | null
          }
          if (data.tokenEpoch && typeof data.tokenEpoch === 'object') {
            row.tokenEpoch += (data.tokenEpoch as { increment: number }).increment
          }
          count += 1
        }
        return { count }
      }
    },
    mailboxGrant: {
      deleteMany: async () => ({ count: 0 })
    }
  }
  return { prisma, rows, log }
}

test('routingIdentity: deterministic seal, not the userId, openable by the server', async () => {
  const sealed = await routingIdentity('u-han')
  assert.notEqual(sealed, 'u-han', 'the DB value is not the raw userId (D2)')
  assert.equal(
    await routingIdentity('u-han'),
    sealed,
    'deterministic → the [userId, conversationId] index still works'
  )
  assert.equal(await openAtRest(sealed), 'u-han', 'the server can still open it for routing')
  assert.notEqual(await routingIdentity('u-ken'), sealed, 'different user → different value')
})

test('routingCandidates: one canonical (sealed) value, no plaintext candidate', async () => {
  const candidates = await routingCandidates('u-han')
  assert.deepEqual(candidates, [await routingIdentity('u-han')])
  assert.notEqual(candidates[0], 'u-han', 'the raw userId is never a candidate')
})

test('resolveRoutingUser: sealed → userId, plaintext/empty → null', async () => {
  assert.equal(await resolveRoutingUser(await routingIdentity('u-han')), 'u-han')
  assert.equal(
    await resolveRoutingUser('u-plaintext'),
    null,
    'plaintext values are no longer recognized'
  )
  assert.equal(await resolveRoutingUser(null), null)
  assert.equal(await resolveRoutingUser(''), null)
})

test('upsertMembership: a new row is stored sealed (not the raw userId)', async () => {
  const { prisma, rows } = makeFake()
  await upsertMembership(prisma, { userId: 'u-han', conversationId: 'c1', token: TOKEN_1 })

  assert.equal(rows.length, 1)
  assert.notEqual(rows[0]!.userId, 'u-han')
  assert.equal(await openAtRest(rows[0]!.userId), 'u-han', 'routing can still resolve the user')
  assert.match(rows[0]!.tokenHash, /^[a-f0-9]{64}$/, 'the token is stored as SHA-256 hex')
  assert.equal(rows[0]!.tokenHash, hashGroupToken(TOKEN_1), 'the hash matches the raw token')
  assert.equal(
    rows[0]!.readerTag,
    conversationScopedTag('c1', 'u-han'),
    'readerTag is the same value the receipt/view-once readers derive'
  )
})

test('upsertMembership: an old plaintext row is not recognized → a new sealed row', async () => {
  const { prisma, rows, log } = makeFake([
    {
      id: 'row-1',
      userId: 'u-han',
      conversationId: 'c1',
      tokenHash: 'old',
      tokenEpoch: 0,
      expiresAt: new Date()
    }
  ])

  await upsertMembership(prisma, { userId: 'u-han', conversationId: 'c1', token: TOKEN_2 })

  assert.deepEqual(log, ['findFirst', 'create'], 'no match → a new row is created')
  const created = rows[1]!
  assert.notEqual(created.userId, 'u-han')
  assert.equal(await openAtRest(created.userId), 'u-han', 'the new row is sealed')
  assert.equal(created.tokenHash, hashGroupToken(TOKEN_2))
})

test('upsertMembership: a legitimate repeat replaces the token (rotation)', async () => {
  const { prisma, rows } = makeFake()
  await upsertMembership(prisma, { userId: 'u-han', conversationId: 'c1', token: TOKEN_1 })
  await upsertMembership(prisma, { userId: 'u-han', conversationId: 'c1', token: TOKEN_2 })

  assert.equal(rows.length, 1, 'deterministic seal → findFirst finds the same row')
  assert.equal(rows[0]!.tokenHash, hashGroupToken(TOKEN_2))
})

test('upsertMembership createOnly: a message token does not overwrite a member token', async () => {
  const { prisma, rows, log } = makeFake()
  await upsertMembership(prisma, { userId: 'u-han', conversationId: 'c1', token: TOKEN_1 })
  await upsertMembership(prisma, {
    userId: 'u-han',
    conversationId: 'c1',
    token: TOKEN_2,
    createOnly: true
  })

  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.tokenHash, hashGroupToken(TOKEN_1), 'the old token must survive')
  assert.deepEqual(log, ['findFirst', 'create', 'findFirst'], 'a different token is not updated')
})

test('upsertMembership createOnly: the same token extends expiry', async () => {
  const oldExpiry = new Date('2026-01-01T00:00:00.000Z')
  const newExpiry = new Date('2026-02-01T00:00:00.000Z')
  const { prisma, rows, log } = makeFake([
    {
      id: 'row-1',
      userId: await routingIdentity('u-han'),
      conversationId: 'c1',
      tokenHash: hashGroupToken(TOKEN_1),
      tokenEpoch: 0,
      expiresAt: oldExpiry
    }
  ])

  await upsertMembership(prisma, {
    userId: 'u-han',
    conversationId: 'c1',
    token: TOKEN_1,
    createOnly: true,
    expiresAt: newExpiry
  })

  assert.equal(rows[0]!.tokenHash, hashGroupToken(TOKEN_1), 'the token does not change')
  assert.equal(
    rows[0]!.expiresAt.toISOString(),
    newExpiry.toISOString(),
    'sliding refresh still works'
  )
  assert.deepEqual(log, ['findFirst', 'update'], 'only expiry is written')
})

test('upsertMemberships: 500 members are written with one findMany + one createMany', async () => {
  const { prisma, rows, log } = makeFake()
  const inputs = Array.from({ length: 500 }, (_, index) => ({
    userId: `user-${index}`,
    token: `${index.toString(36).padStart(8, '0')}${'A'.repeat(35)}`,
    tokenEpoch: 7
  }))

  const result = await upsertMemberships(prisma, 'c1', inputs)

  assert.equal(result.created, 500)
  assert.equal(rows.length, 500)
  assert.deepEqual(log, ['findMany', 'createMany'], 'not 2 queries per member')
  assert.ok(
    rows.every((row) => row.userId && row.userId !== 'user-0'),
    'every routing id is sealed'
  )
  assert.ok(
    rows.every((row) => row.tokenEpoch === 7),
    'the caller epoch does not fall back to 0'
  )
})

test('upsertMemberships createOnly: an existing member token is not overwritten', async () => {
  const { prisma, rows, log } = makeFake([
    {
      id: 'row-1',
      userId: await routingIdentity('u-han'),
      conversationId: 'c1',
      tokenHash: hashGroupToken(TOKEN_1),
      tokenEpoch: 0,
      expiresAt: new Date('2026-01-01T00:00:00.000Z')
    }
  ])

  const result = await upsertMemberships(prisma, 'c1', [{ userId: 'u-han', token: TOKEN_2 }], {
    createOnly: true
  })

  assert.equal(result.skipped, 1)
  assert.equal(rows[0]!.tokenHash, hashGroupToken(TOKEN_1))
  assert.deepEqual(log, ['findMany'], 'a different token is not written')
})

test('upsertMemberships createOnly: the same token extends expiry in a batch', async () => {
  const oldExpiry = new Date('2026-01-01T00:00:00.000Z')
  const { prisma, rows, log } = makeFake([
    {
      id: 'row-1',
      userId: await routingIdentity('u-han'),
      conversationId: 'c1',
      tokenHash: hashGroupToken(TOKEN_1),
      tokenEpoch: 0,
      expiresAt: oldExpiry
    }
  ])

  const result = await upsertMemberships(prisma, 'c1', [{ userId: 'u-han', token: TOKEN_1 }], {
    createOnly: true
  })

  assert.equal(result.extended, 1)
  assert.ok(rows[0]!.expiresAt > oldExpiry)
  assert.deepEqual(log, ['findMany', 'updateMany'])
})

test('findMembership/deleteMembership: recognize sealed rows only', async () => {
  const sealedRow = makeFake([
    {
      id: 'row-1',
      userId: await routingIdentity('u-han'),
      conversationId: 'c1',
      tokenHash: 'h1',
      tokenEpoch: 0,
      expiresAt: new Date()
    }
  ])
  assert.equal(
    await findMembership(sealedRow.prisma, { userId: 'u-han', conversationId: 'c1' }),
    true
  )
  assert.equal(
    await deleteMembership(sealedRow.prisma, { userId: 'u-han', conversationId: 'c1' }),
    1
  )
  assert.equal(sealedRow.rows.length, 0)

  const plaintextRow = makeFake([
    {
      id: 'row-1',
      userId: 'u-plaintext',
      conversationId: 'c2',
      tokenHash: 'h2',
      tokenEpoch: 0,
      expiresAt: new Date()
    }
  ])
  assert.equal(
    await findMembership(plaintextRow.prisma, { userId: 'u-plaintext', conversationId: 'c2' }),
    false
  )
  assert.equal(
    await deleteMembership(plaintextRow.prisma, { userId: 'u-plaintext', conversationId: 'c2' }),
    0
  )

  const empty = makeFake()
  assert.equal(await findMembership(empty.prisma, { userId: 'u-x', conversationId: 'c9' }), false)
  assert.equal(await deleteMembership(empty.prisma, { userId: 'u-x', conversationId: 'c9' }), 0)
})

test('removeMembershipAndNotify: delete fails → no removal event is sent', async () => {
  const { prisma } = makeFake([
    {
      id: 'row-1',
      userId: await routingIdentity('u-han'),
      conversationId: 'c1',
      tokenHash: 'h1',
      tokenEpoch: 0,
      expiresAt: new Date()
    }
  ])
  prisma.userHiddenConversation.deleteMany = async () => {
    throw new Error('db down')
  }
  let notified = 0

  await assert.rejects(
    removeMembershipAndNotify(prisma, { userId: 'u-han', conversationId: 'c1' }, async () => {
      notified += 1
    }),
    /db down/
  )
  assert.equal(notified, 0, 'the client must not see removed before the row is deleted')
})

test('purgeSealedUserRows: clears sealed memberships, stories, blocks and mailbox rows', async () => {
  const tag = await routingIdentity('u-han')
  const seed = deriveMailboxTagSeed('member-u-han')
  const otherSeed = deriveMailboxTagSeed('member-u-other')
  const rows: UhcRow[] = [
    {
      id: 'row-1',
      userId: tag,
      conversationId: 'c1',
      tokenHash: 'h1',
      tokenEpoch: 0,
      mailboxGrantHash: 'grant-hash-1',
      mailboxTagSeed: seed,
      expiresAt: new Date()
    },
    {
      id: 'row-2',
      userId: await routingIdentity('u-other'),
      conversationId: 'c1',
      tokenHash: 'h3',
      tokenEpoch: 0,
      mailboxTagSeed: otherSeed,
      expiresAt: new Date()
    }
  ]
  const calls: string[] = []

  let deletedGrantHashes: string[] = []
  let deletedCredentialTags: string[] = []
  let deletedItemTags: string[] = []
  const prisma: SealedOwnedRowsPrisma = {
    userHiddenConversation: {
      findMany: async ({ where }) => {
        const candidates = (where.userId as { in: string[] }).in
        return rows
          .filter((r) => r.userId !== null && candidates.includes(r.userId))
          .map((r) => ({
            mailboxGrantHash: r.mailboxGrantHash ?? null,
            mailboxTagSeed: r.mailboxTagSeed ?? null
          }))
      },
      deleteMany: async ({ where }) => {
        calls.push('membership')
        const candidates = (where.userId as { in: string[] }).in
        const before = rows.length
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          const r = rows[i]!
          if (r.userId !== null && candidates.includes(r.userId)) rows.splice(i, 1)
        }
        return { count: before - rows.length }
      }
    },
    story: {
      deleteMany: async ({ where }) => {
        const candidates = (where as { authorTag: { in: string[] } }).authorTag.in
        assert.ok(candidates.includes(tag), 'candidates include the active key tag')
        calls.push('story')
        return { count: 1 }
      }
    },
    blockedUser: {
      deleteMany: async ({ where }) => {
        calls.push('blockedUser')
        assert.ok(
          Array.isArray((where as { OR?: unknown[] }).OR),
          'blocked users are looked up via OR'
        )
        return { count: 2 }
      }
    },
    report: {
      deleteMany: async ({ where }) => {
        calls.push('report')
        assert.ok(
          Array.isArray((where as { OR?: unknown[] }).OR),
          'reports are looked up via OR reporter/reported'
        )
        return { count: 1 }
      }
    },
    messageRequest: {
      deleteMany: async ({ where }) => {
        calls.push('messageRequest')
        assert.ok(
          Array.isArray((where as { userId?: { in?: string[] } }).userId?.in),
          'requests are looked up by sealed id'
        )
        return { count: 1 }
      }
    },
    mailboxGrant: {
      deleteMany: async ({ where }) => {
        deletedGrantHashes = (where as { tokenHash: { in: string[] } }).tokenHash.in
        return { count: deletedGrantHashes.length }
      }
    },
    mailboxCredential: {
      deleteMany: async ({ where }) => {
        deletedCredentialTags = (where as { tag: { in: string[] } }).tag.in
        return { count: deletedCredentialTags.length }
      }
    },
    mailboxItem: {
      deleteMany: async ({ where }) => {
        deletedItemTags = (where as { recipientTag: { in: string[] } }).recipientTag.in
        return { count: deletedItemTags.length }
      }
    }
  }

  await purgeSealedUserRows(prisma, 'u-han')

  assert.deepEqual(deletedGrantHashes, ['grant-hash-1'])
  const expectedTags = retainedHandleEpochs()
    .map((epoch) => deriveExpectedMailboxTag({ tagSeed: seed, epoch }))
    .sort()
  const otherTags = retainedHandleEpochs().map((epoch) =>
    deriveExpectedMailboxTag({ tagSeed: otherSeed, epoch })
  )
  assert.deepEqual([...deletedCredentialTags].sort(), expectedTags)
  assert.deepEqual([...deletedItemTags].sort(), expectedTags)
  assert.equal(
    deletedCredentialTags.some((item) => otherTags.includes(item)),
    false
  )
  assert.equal(
    deletedItemTags.some((item) => otherTags.includes(item)),
    false
  )
  assert.deepEqual(
    rows.map((r) => r.id),
    ['row-2'],
    "another user's rows are not deleted"
  )
  assert.deepEqual(calls, ['membership', 'story', 'blockedUser', 'report', 'messageRequest'])
})

test('deleteMembership: revokes the membership grant and mailbox credential/item rows', async () => {
  const seed = deriveMailboxTagSeed('member-group-u-han')
  let deletedGrants: string[] = []
  let deletedCredentialTags: string[] = []
  let deletedItemTags: string[] = []
  const prisma = {
    userHiddenConversation: {
      findMany: async () => [{ mailboxGrantHash: 'grant-group-1', mailboxTagSeed: seed }],
      deleteMany: async () => ({ count: 1 })
    },
    mailboxGrant: {
      deleteMany: async ({ where }: { where: { tokenHash: { in: string[] } } }) => {
        deletedGrants = where.tokenHash.in
        return { count: deletedGrants.length }
      }
    },
    mailboxCredential: {
      deleteMany: async ({ where }: { where: { tag: { in: string[] } } }) => {
        deletedCredentialTags = where.tag.in
        return { count: deletedCredentialTags.length }
      }
    },
    mailboxItem: {
      deleteMany: async ({ where }: { where: { recipientTag: { in: string[] } } }) => {
        deletedItemTags = where.recipientTag.in
        return { count: deletedItemTags.length }
      }
    }
  } as unknown as MembershipPrisma

  const removed = await deleteMembership(prisma, { userId: 'u-han', conversationId: 'group-1' })

  assert.equal(removed, 1)
  assert.deepEqual(deletedGrants, ['grant-group-1'])
  const expectedTags = retainedHandleEpochs()
    .map((epoch) => deriveExpectedMailboxTag({ tagSeed: seed, epoch }))
    .sort()
  assert.deepEqual([...deletedCredentialTags].sort(), expectedTags)
  assert.deepEqual([...deletedItemTags].sort(), expectedTags)
})

test('Tier 1.2 wiring: no raw userId write to UserHiddenConversation', () => {
  const handlers = read('../src/network/realtimeHandlers.ts')
  const conversations = read('../src/routes/conversations.ts')
  const users = read('../src/routes/users.ts')
  const presence = read('../src/utils/conversationPresence.ts')

  for (const [name, src] of [
    ['realtimeHandlers', handlers],
    ['conversations', conversations]
  ] as const) {
    assert.doesNotMatch(
      src,
      /userHiddenConversation\.upsert\(/,
      `${name}: writes must go through upsertMembership (sealing)`
    )
    assert.doesNotMatch(
      src,
      /userHiddenConversation\.delete\(\{[\s\S]{0,80}userId_conversationId/,
      `${name}: revocation must go through deleteMembership (canonical sealed value)`
    )
  }

  assert.equal(
    (handlers.match(/upsertMemberships?\(/g) || []).length +
      (conversations.match(/upsertMemberships?\(/g) || []).length,
    2,
    'handlers and conversations remain as membership write paths'
  )
  assert.match(
    users,
    /await resolveRoutingUser\(p\.userId\)/,
    'profile broadcast opens the peer routing identity'
  )
  assert.match(presence, /openAtRest\(row\.userId\)/, 'presence opens the peer routing identity')
  assert.match(presence, /conversationScopedTag\(/, 'presence uses a per-conversation tag')
})

test('revokeConversationTokens: bumps only 1:1 membership epochs of the account', async () => {
  const updates: Array<Record<string, unknown>> = []
  const prisma = {
    userHiddenConversation: {
      updateMany: async ({
        where,
        data
      }: {
        where: Record<string, unknown>
        data: Record<string, unknown>
      }) => {
        updates.push({ where, data })
        return { count: 3 }
      }
    }
  }

  const count = await revokeConversationTokens(prisma, 'u-han')

  assert.equal(count, 3)
  const [update] = updates
  const where = update!.where as {
    userId: { in: string[] }
    conversation: { groupState: { is: null } }
  }
  assert.deepEqual(
    where.userId.in,
    await routingCandidates('u-han'),
    'sealed routing value, not the raw userId'
  )
  assert.deepEqual(
    where.conversation,
    { groupState: { is: null } },
    'group rows must keep the group key epoch'
  )
  assert.deepEqual(
    update!.data,
    { tokenEpoch: { increment: 1 } },
    'epoch bump keeps the token hash usable after re-sync'
  )
})
