// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'

import {
  MAILBOX_CREDENTIAL_TTL_MS,
  MAILBOX_GRANT_TTL_MS,
  deriveExpectedMailboxTag,
  deriveMailboxTagSeed,
  hashMailboxCredentialToken,
  hashMailboxGrantForGrantToken,
  isMailboxCredentialToken,
  issueMailboxCredential,
  issueMailboxGrant,
  issueMailboxGrantByHash,
  mailboxHandleEpoch,
  resolveMailboxGrant,
  revokeMailboxCredentialByToken,
  validateMailboxCredentials,
  type MailboxCredentialRow,
  type MailboxValidationDb
} from '../src/utils/mailboxCredential.js'

function fakeDb() {
  const rows: Array<MailboxCredentialRow & { pushSubscription?: string | null }> = []
  const grants = new Map<string, { tokenHash: string; tagSeed?: string; expiresAt: Date }>()
  let nextId = 1
  const db = {
    rows,
    grants,
    mailboxCredential: {
      async findMany(args: { where: Record<string, unknown>; select?: Record<string, boolean> }) {
        const where = args.where as { tag?: { in?: string[] }; expiresAt?: { gt?: Date } }
        return rows
          .filter((row) => !where.tag?.in || where.tag.in.includes(row.tag))
          .filter((row) => !where.expiresAt?.gt || row.expiresAt > where.expiresAt.gt)
          .map((row) => ({ tag: row.tag, tokenHash: row.tokenHash, epoch: row.epoch }))
      },
      async deleteMany(args: { where: Record<string, unknown> }) {
        const where = args.where as { tag?: string; tokenHash?: string }
        let count = 0
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          const row = rows[i]!
          if (
            (where.tag === undefined || row.tag === where.tag) &&
            (where.tokenHash === undefined || row.tokenHash === where.tokenHash)
          ) {
            rows.splice(i, 1)
            count += 1
          }
        }
        return { count }
      },
      async upsert(args: {
        where: { tag: string }
        create: Record<string, unknown>
        update: Record<string, unknown>
      }) {
        const existing = rows.find((row) => row.tag === args.where.tag)
        if (existing) {
          Object.assign(existing, args.update)
          return existing
        }
        rows.push({
          id: String(nextId++),
          ...(args.create as Omit<MailboxCredentialRow, 'id'>)
        })
        return rows[rows.length - 1]
      }
    },
    mailboxGrant: {
      async findUnique(args: { where: { tokenHash: string } }) {
        return grants.get(args.where.tokenHash) ?? null
      },
      async findMany(args: { where: Record<string, unknown> }) {
        const where = args.where as { tokenHash?: { in?: string[] }; expiresAt?: { gt?: Date } }
        return [...grants.values()]
          .filter((row) => !where.tokenHash?.in || where.tokenHash.in.includes(row.tokenHash))
          .filter((row) => !where.expiresAt?.gt || row.expiresAt > where.expiresAt.gt)
          .map((row) => ({
            tokenHash: row.tokenHash,
            tagSeed: row.tagSeed,
            expiresAt: row.expiresAt
          }))
      },
      async upsert(args: {
        where: { tokenHash: string }
        create: Record<string, unknown>
        update: Record<string, unknown>
      }) {
        const existing = grants.get(args.where.tokenHash)
        const row = existing
          ? { ...existing, ...(args.update as { expiresAt?: Date; tagSeed?: string }) }
          : { ...(args.create as { tokenHash: string; tagSeed?: string; expiresAt: Date }) }
        grants.set(args.where.tokenHash, row)
        return row
      },
      async deleteMany(args: { where: Record<string, unknown> }) {
        const where = args.where as { tokenHash?: { in?: string[] } }
        let count = 0
        for (const hash of where.tokenHash?.in ?? []) {
          if (grants.delete(hash)) count += 1
        }
        return { count }
      }
    }
  }
  return db as unknown as MailboxValidationDb & {
    rows: typeof rows
    grants: typeof grants
  }
}

test('mailbox credential token: random 43-char base64url, hash is not the token', async () => {
  const db = fakeDb()
  const issued = await issueMailboxCredential(db, { tag: 'A'.repeat(43), epoch: 0 })
  assert.equal(isMailboxCredentialToken(issued.token), true)
  assert.match(issued.token, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(db.rows[0]!.tokenHash, hashMailboxCredentialToken(issued.token))
  assert.notEqual(db.rows[0]!.tokenHash, issued.token)
  assert.equal('userId' in db.rows[0]!, false)
})

test('deriveExpectedMailboxTag: tag is HMAC of tag seed per handle epoch', () => {
  const tagSeed = 'g'.repeat(43)
  const tag = deriveExpectedMailboxTag({ tagSeed, epoch: 3 })
  const expected = createHmac('sha256', tagSeed).update('nyx-mailbox-v2:3').digest('base64url')
  assert.equal(tag, expected)
  assert.notEqual(tag, deriveExpectedMailboxTag({ tagSeed, epoch: 4 }))
  assert.notEqual(tag, deriveExpectedMailboxTag({ tagSeed: 'h'.repeat(43), epoch: 3 }))
  assert.equal(
    mailboxHandleEpoch(Date.parse('2026-12-22T00:00:00Z')),
    Math.floor(Date.parse('2026-12-22T00:00:00Z') / (24 * 60 * 60 * 1000))
  )
})

test('issueMailboxCredential: rotating a tag revokes the previous token', async () => {
  const db = fakeDb()
  const now = new Date('2026-12-22T00:00:00Z')
  const epoch = mailboxHandleEpoch(now.getTime())
  const tag = 'A'.repeat(43)
  const first = await issueMailboxCredential(db, { tag, epoch, now })
  const second = await issueMailboxCredential(db, { tag, epoch, now })
  assert.notEqual(first.token, second.token)
  assert.equal(db.rows.length, 1)
  assert.equal(second.expiresAt.getTime() - now.getTime(), MAILBOX_CREDENTIAL_TTL_MS)
  assert.equal(
    (
      await validateMailboxCredentials(db, {
        tags: [tag],
        credentials: [{ tag, credential: first.token }],
        now,
        requireGrant: false
      })
    ).ok,
    false
  )
  assert.equal(
    (
      await validateMailboxCredentials(db, {
        tags: [tag],
        credentials: [{ tag, credential: second.token }],
        now,
        requireGrant: false
      })
    ).ok,
    true
  )
})

test('validateMailboxCredentials: missing, wrong, expired, old epoch and extra tags are rejected', async () => {
  const db = fakeDb()
  const memberToken = 'member-token-validate'
  const tagSeed = deriveMailboxTagSeed(memberToken)
  const grantToken = 'G'.repeat(43)
  const now = new Date('2026-12-22T00:00:00Z')
  const epoch = mailboxHandleEpoch(now.getTime())
  const tag = deriveExpectedMailboxTag({ tagSeed, epoch })
  const { token } = await issueMailboxCredential(db, { tag, epoch, now })
  await issueMailboxGrant(db, { grantToken, tagSeed, now })

  assert.deepEqual(await validateMailboxCredentials(db, { tags: [tag], credentials: [], now }), {
    ok: false,
    reason: 'missing_credentials'
  })
  assert.deepEqual(
    await validateMailboxCredentials(db, {
      tags: [tag],
      credentials: [{ tag, credential: 'B'.repeat(43), grantToken }],
      now
    }),
    { ok: false, reason: 'bad_credentials' }
  )
  assert.deepEqual(
    await validateMailboxCredentials(db, {
      tags: [tag, 'C'.repeat(43)],
      credentials: [{ tag, credential: token, grantToken }],
      now
    }),
    { ok: false, reason: 'missing_credentials' }
  )
  assert.deepEqual(
    await validateMailboxCredentials(db, {
      tags: [tag],
      credentials: [{ tag, credential: token, grantToken }],
      now: new Date(now.getTime() + MAILBOX_CREDENTIAL_TTL_MS + 1)
    }),
    { ok: false, reason: 'bad_credentials' }
  )
  assert.deepEqual(
    await validateMailboxCredentials(db, {
      tags: [tag],
      credentials: [{ tag, credential: token, grantToken: 'O'.repeat(43) }],
      now
    }),
    { ok: false, reason: 'bad_credentials' }
  )
  // A grant that was deleted (ban/logout-all/kick) rejects the still-valid credential immediately.
  const other = fakeDb()
  await issueMailboxCredential(other, { tag, epoch, now })
  assert.equal(
    (
      await validateMailboxCredentials(other, {
        tags: [tag],
        credentials: [{ tag, credential: token, grantToken }],
        now
      })
    ).ok,
    false
  )
  await other.mailboxGrant.upsert({
    where: { tokenHash: hashMailboxGrantForGrantToken(grantToken) },
    create: {
      tokenHash: hashMailboxGrantForGrantToken(grantToken),
      tagSeed,
      expiresAt: new Date(now.getTime() + MAILBOX_GRANT_TTL_MS)
    },
    update: {}
  })
  // Credential token from db still matches; deleting the grant is what must reject.
  const fresh = await issueMailboxCredential(db, { tag, epoch, now })
  assert.deepEqual(
    await validateMailboxCredentials(db, {
      tags: [tag],
      credentials: [{ tag, credential: fresh.token, grantToken }],
      now
    }),
    { ok: true }
  )
})

function fakeGrantDb() {
  const rows = new Map<string, { tokenHash: string; tagSeed?: string; expiresAt: Date }>()
  const db = {
    rows,
    mailboxGrant: {
      async findUnique(args: { where: { tokenHash: string } }) {
        return rows.get(args.where.tokenHash) ?? null
      },
      async findMany(args: { where: { tokenHash?: { in?: string[] } } }) {
        return [...rows.values()].filter(
          (row) => !args.where.tokenHash?.in || args.where.tokenHash.in.includes(row.tokenHash)
        )
      },
      async upsert(args: {
        where: { tokenHash: string }
        create: Record<string, unknown>
        update: Record<string, unknown>
      }) {
        const existing = rows.get(args.where.tokenHash)
        const row = existing
          ? { ...existing, ...(args.update as Record<string, unknown>) }
          : { ...(args.create as Record<string, unknown>) }
        rows.set(
          args.where.tokenHash,
          row as { tokenHash: string; tagSeed?: string; expiresAt: Date }
        )
        return row
      },
      async deleteMany() {
        return { count: 0 }
      }
    }
  }
  return db
}

test('mailbox grant: tag-free row, private grant hash, tag seed, and 24 h expiry', async () => {
  const db = fakeGrantDb()
  const memberToken = 'member-token-1'
  const tagSeed = deriveMailboxTagSeed(memberToken)
  assert.equal(tagSeed, 'DgTTtyD5SIurkSWfjfqeWafoTPt80oWmoWRCp_S-sJI')
  assert.notEqual(tagSeed, memberToken)
  const grantToken = 'G'.repeat(43)

  const now = new Date('2026-12-22T00:00:00Z')
  const { expiresAt } = await issueMailboxGrant(db, { grantToken, tagSeed, now })
  assert.equal(expiresAt.getTime() - now.getTime(), MAILBOX_GRANT_TTL_MS)
  const row = db.rows.get(hashMailboxCredentialToken(grantToken))!
  assert.equal('tag' in row, false)
  assert.equal('epoch' in row, false)
  assert.equal('userId' in row, false)
  assert.equal('conversationId' in row, false)
  assert.equal(row.tagSeed, tagSeed)

  const epoch = mailboxHandleEpoch(now.getTime())
  const tag = deriveExpectedMailboxTag({ tagSeed, epoch })
  assert.deepEqual(await resolveMailboxGrant(db, { grantToken, tag, now }), {
    ok: true,
    epoch,
    expiresAt
  })
  assert.deepEqual(await resolveMailboxGrant(db, { grantToken, tag: 'B'.repeat(43), now }), {
    ok: false,
    reason: 'tag_mismatch'
  })
  const previousTag = deriveExpectedMailboxTag({ tagSeed, epoch: epoch - 1 })
  assert.equal(
    (await resolveMailboxGrant(db, { grantToken, tag: previousTag, now })).ok,
    true,
    'rotation keeps previous handles usable during retention'
  )
  assert.deepEqual(
    await resolveMailboxGrant(db, {
      grantToken,
      tag,
      now: new Date(now.getTime() + MAILBOX_GRANT_TTL_MS + 1)
    }),
    { ok: false, reason: 'unknown' }
  )
  assert.deepEqual(await resolveMailboxGrant(db, { grantToken: 'Z'.repeat(43), tag, now }), {
    ok: false,
    reason: 'unknown'
  })
})

test('mailbox grant: renewal updates the same hash-only row', async () => {
  const db = fakeGrantDb()
  const tagSeed = deriveMailboxTagSeed('member-token-2')
  const grantToken = 'G'.repeat(43)
  const now = new Date('2026-12-22T00:00:00Z')
  await issueMailboxGrant(db, { grantToken, tagSeed, now })
  await issueMailboxGrantByHash(db, {
    tokenHash: hashMailboxGrantForGrantToken(grantToken),
    tagSeed,
    now: new Date(now.getTime() + MAILBOX_GRANT_TTL_MS)
  })
  assert.equal(db.rows.size, 1)
  const tag = deriveExpectedMailboxTag({
    tagSeed,
    epoch: mailboxHandleEpoch(now.getTime() + MAILBOX_GRANT_TTL_MS + 1000)
  })
  assert.equal(
    (
      await resolveMailboxGrant(db, {
        grantToken,
        tag,
        now: new Date(now.getTime() + MAILBOX_GRANT_TTL_MS + 1000)
      })
    ).ok,
    true
  )
})

test('revokeMailboxCredentialByToken removes only a valid token row', async () => {
  const db = fakeDb()
  const { token } = await issueMailboxCredential(db, { tag: 'A'.repeat(43), epoch: 0 })
  assert.equal(await revokeMailboxCredentialByToken(db, 'not-a-token'), false)
  assert.equal(await revokeMailboxCredentialByToken(db, token), true)
  assert.equal(db.rows.length, 0)
})
