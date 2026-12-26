// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  PQ_SEAL_V2_MAGIC,
  PQ_SEAL_V2_MIN_BYTES,
  SEALED_SENDER_HEADER_BYTES,
  SEALED_SENDER_MAGIC,
  encodeSealedSenderPayload,
  sealedSenderBucket,
  sealedSenderBytesToBase64Url,
  type SealedSenderKind
} from '@nyx/shared'
import {
  MAILBOX_MAX_ITEMS_PER_POST,
  MAILBOX_MAX_PULL_BYTES,
  MAILBOX_MAX_TAGS_PER_PULL,
  MAILBOX_TTL_MS,
  claimMailboxIdempotency,
  isMailboxIdempotentReplay,
  mailboxIdempotencyKey,
  normalizeMailboxRow,
  postMailboxItems,
  pullMailboxItems,
  releaseMailboxIdempotency,
  validateMailboxPostItems,
  validateMailboxPullTags,
  type MailboxDb,
  type MailboxRow
} from '../src/utils/mailbox.js'

const NOW = new Date('2026-12-22T08:00:00Z')
const BUCKET = sealedSenderBucket(NOW.getTime())
const HANDLE = Uint8Array.from({ length: 32 }, (_, index) => index + 1)
const TAG = sealedSenderBytesToBase64Url(HANDLE)
const OTHER_HANDLE = Uint8Array.from({ length: 32 }, (_, index) => 0xff - index)
const OTHER_TAG = sealedSenderBytesToBase64Url(OTHER_HANDLE)

function dummySealed(extra = 0): Uint8Array {
  const sealed = new Uint8Array(PQ_SEAL_V2_MIN_BYTES + extra)
  new DataView(sealed.buffer).setUint32(0, PQ_SEAL_V2_MAGIC, false)
  return sealed
}

function makePayload(
  options: {
    kind?: SealedSenderKind
    handle?: Uint8Array
    bucket?: number
    extraSealed?: number
  } = {}
): string {
  return encodeSealedSenderPayload({
    version: 1,
    kind: options.kind ?? 'MESSAGE',
    recipientHandle: options.handle ?? HANDLE,
    bucket: options.bucket ?? BUCKET,
    sealed: dummySealed(options.extraSealed ?? 0)
  })
}

function writeU64(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, Math.floor(value / 0x100000000), false)
  view.setUint32(offset + 4, value >>> 0, false)
}

const KIND_CODES: Record<SealedSenderKind, number> = {
  MESSAGE: 1,
  KEY_REQUEST: 2,
  KEY_ENVELOPE: 3,
  META: 4,
  COVER: 5,
  RECEIPT: 6,
  VIEW_ONCE: 7
}

function rawSealedPayload(kind: SealedSenderKind, sealedBytes: number): string {
  const total = SEALED_SENDER_HEADER_BYTES + sealedBytes
  const bytes = new Uint8Array(total)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, SEALED_SENDER_MAGIC, false)
  bytes[4] = 1
  bytes[5] = KIND_CODES[kind]
  bytes.set(HANDLE, 6)
  writeU64(view, 38, BUCKET)
  view.setUint32(46, sealedBytes, false)
  const sealed = bytes.subarray(SEALED_SENDER_HEADER_BYTES)
  new DataView(sealed.buffer, sealed.byteOffset, sealed.byteLength).setUint32(
    0,
    PQ_SEAL_V2_MAGIC,
    false
  )
  return Buffer.from(bytes).toString('base64url')
}

interface FakeRow extends MailboxRow {
  seq: bigint
}

function makeDb(rows: FakeRow[] = []): {
  db: MailboxDb
  rows: FakeRow[]
  created: Array<Record<string, unknown>>
} {
  const created: Array<Record<string, unknown>> = []
  let nextSeq = rows.reduce((max, row) => (row.seq > max ? row.seq : max), 0n) + 1n
  const db: MailboxDb = {
    mailboxItem: {
      createMany: async ({ data }) => {
        for (const entry of data) {
          created.push(entry)
          rows.push({
            seq: nextSeq++,
            recipientTag: String(entry.recipientTag),
            kind: String(entry.kind),
            payload: String(entry.payload),
            createdAtBucket: Number(entry.createdAtBucket),
            expiresAt: entry.expiresAt as Date
          })
        }
        return { count: data.length }
      },
      findMany: async ({ where, take }) => {
        const w = where as {
          recipientTag: { in: string[] }
          expiresAt: { gt: Date }
          seq?: { gt: bigint }
        }
        return rows
          .filter((row) => w.recipientTag.in.includes(row.recipientTag))
          .filter((row) => new Date(row.expiresAt).getTime() > w.expiresAt.gt.getTime())
          .filter((row) => (w.seq?.gt !== undefined ? row.seq > w.seq.gt : true))
          .sort((a, b) => (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0))
          .slice(0, take)
          .map((row) => ({ ...row }))
      },
      deleteMany: async () => ({ count: 0 })
    }
  }
  return { db, rows, created }
}

test('mailbox idempotency: NX claim blocks a concurrent retry and releases on failure', async () => {
  const store = new Map<string, string>()
  const redis = {
    async get(key: string) {
      return store.get(key) ?? null
    },
    async set(key: string, value: string, options: { NX: true; EX: number }) {
      if (options.NX && store.has(key)) return null
      assert.equal(options.EX, 86_400)
      store.set(key, value)
      return 'OK'
    },
    async del(key: string) {
      return store.delete(key) ? 1 : 0
    }
  }
  const tags = [TAG, OTHER_TAG]
  const key = 'idem-key-1234567890'

  assert.equal(await isMailboxIdempotentReplay(redis, tags, key), false)
  assert.equal(await claimMailboxIdempotency(redis, tags, key, 86_400), 'claimed')
  assert.equal(await claimMailboxIdempotency(redis, tags, key, 86_400), 'duplicate')
  assert.equal(await isMailboxIdempotentReplay(redis, tags, key), true)
  await releaseMailboxIdempotency(redis, tags, key)
  assert.equal(await claimMailboxIdempotency(redis, [...tags].reverse(), key, 86_400), 'claimed')
  assert.equal(store.has(mailboxIdempotencyKey(tags, key)), true)

  const failing = {
    async set() {
      throw new Error('redis down')
    }
  }
  assert.equal(await claimMailboxIdempotency(failing, tags, key, 86_400), 'unavailable')
})

test('mailbox validation: closed kinds, tag/header match, fresh bucket, and size caps', () => {
  const good = makePayload({ kind: 'MESSAGE' })
  assert.deepEqual(validateMailboxPostItems([], NOW), { ok: false, reason: 'empty_batch' })

  const tooMany = Array.from({ length: MAILBOX_MAX_ITEMS_PER_POST + 1 }, () => ({
    recipientTag: TAG,
    kind: 'MESSAGE',
    payload: good
  }))
  assert.deepEqual(validateMailboxPostItems(tooMany, NOW), {
    ok: false,
    reason: 'too_many_items'
  })
  assert.deepEqual(
    validateMailboxPostItems([{ recipientTag: 'short', kind: 'MESSAGE', payload: good }], NOW),
    { ok: false, reason: 'bad_tag' }
  )
  assert.deepEqual(
    validateMailboxPostItems([{ recipientTag: TAG, kind: 'CHAT', payload: good }], NOW),
    { ok: false, reason: 'unknown_kind' }
  )
  assert.deepEqual(
    validateMailboxPostItems(
      [{ recipientTag: TAG, kind: 'MESSAGE', payload: 'not+base64url' }],
      NOW
    ),
    { ok: false, reason: 'payload_not_base64url' }
  )
  assert.deepEqual(
    validateMailboxPostItems([{ recipientTag: OTHER_TAG, kind: 'MESSAGE', payload: good }], NOW),
    { ok: false, reason: 'header_mismatch' }
  )
  assert.deepEqual(
    validateMailboxPostItems(
      [{ recipientTag: TAG, kind: 'KEY_ENVELOPE', payload: makePayload({ kind: 'MESSAGE' }) }],
      NOW
    ),
    { ok: false, reason: 'header_mismatch' }
  )
  assert.deepEqual(
    validateMailboxPostItems(
      [{ recipientTag: TAG, kind: 'MESSAGE', payload: makePayload({ bucket: BUCKET - 1 }) }],
      NOW
    ),
    { ok: false, reason: 'stale_bucket' }
  )

  const oversizedControl = rawSealedPayload('KEY_ENVELOPE', 32 * 1024)
  assert.deepEqual(
    validateMailboxPostItems(
      [{ recipientTag: TAG, kind: 'KEY_ENVELOPE', payload: oversizedControl }],
      NOW
    ),
    { ok: false, reason: 'payload_too_large' }
  )
  const oversizedMessage = rawSealedPayload('MESSAGE', 128 * 1024)
  assert.deepEqual(
    validateMailboxPostItems(
      [{ recipientTag: TAG, kind: 'MESSAGE', payload: oversizedMessage }],
      NOW
    ),
    { ok: false, reason: 'payload_too_large' }
  )

  const ok = validateMailboxPostItems(
    [
      { recipientTag: TAG, kind: 'MESSAGE', payload: good },
      {
        recipientTag: TAG,
        kind: 'KEY_ENVELOPE',
        payload: makePayload({ kind: 'KEY_ENVELOPE' })
      }
    ],
    NOW
  )
  assert.equal(ok.ok, true)
  if (ok.ok) {
    assert.equal(ok.items[0]!.recipientTag, TAG)
    assert.equal(ok.items[1]!.kind, 'KEY_ENVELOPE')
  }
})

test('mailbox post: opaque columns only, 7-day TTL, one createMany per batch', async () => {
  const { db, created } = makeDb()
  let calls = 0
  const createMany = db.mailboxItem.createMany
  db.mailboxItem.createMany = async (args) => {
    calls += 1
    return createMany(args)
  }
  const payload = makePayload()
  const written = await postMailboxItems(db, {
    items: [
      { recipientTag: TAG, kind: 'MESSAGE', payload },
      { recipientTag: OTHER_TAG, kind: 'MESSAGE', payload: makePayload({ handle: OTHER_HANDLE }) }
    ],
    now: NOW
  })
  assert.equal(written, 2)
  assert.equal(calls, 1)
  assert.equal(created.length, 2)
  for (const data of created) {
    assert.equal(data.createdAtBucket, BUCKET)
    assert.equal(new Date(data.expiresAt as Date).getTime(), NOW.getTime() + MAILBOX_TTL_MS)
    assert.ok(!('conversationId' in data), 'no conversation id')
    assert.ok(!('senderId' in data), 'no sender id')
    assert.ok(!('userId' in data), 'no user id')
    assert.ok(!('epoch' in data), 'no conversation epoch')
    assert.deepEqual(Object.keys(data).sort(), [
      'createdAtBucket',
      'expiresAt',
      'kind',
      'payload',
      'recipientTag'
    ])
  }
})

test('mailbox pull: tag-scoped, unknown tags empty, cursor/limit/byte truncation', async () => {
  const now = new Date('2026-12-22T09:00:00Z')
  const payload = makePayload()
  const rows: FakeRow[] = [
    {
      seq: 1n,
      recipientTag: TAG,
      kind: 'MESSAGE',
      payload,
      createdAtBucket: BUCKET,
      expiresAt: new Date(now.getTime() + 60_000)
    },
    {
      seq: 2n,
      recipientTag: OTHER_TAG,
      kind: 'MESSAGE',
      payload,
      createdAtBucket: BUCKET,
      expiresAt: new Date(now.getTime() + 60_000)
    },
    {
      seq: 3n,
      recipientTag: TAG,
      kind: 'MESSAGE',
      payload,
      createdAtBucket: BUCKET,
      expiresAt: new Date(now.getTime() - 1)
    },
    {
      seq: 4n,
      recipientTag: TAG,
      kind: 'MESSAGE',
      payload,
      createdAtBucket: BUCKET,
      expiresAt: new Date(now.getTime() + 60_000)
    }
  ]
  const { db } = makeDb(rows)

  const first = await pullMailboxItems(db, { tags: [TAG], limit: 1, now })
  assert.equal(first.items.length, 1)
  assert.equal(first.items[0]!.seq, 1n)
  assert.equal(first.nextCursor, '1')
  assert.equal(first.truncated, true)
  const normalized = normalizeMailboxRow(first.items[0]!)
  assert.deepEqual(normalized, {
    seq: '1',
    recipientTag: TAG,
    kind: 'MESSAGE',
    payload,
    createdAtBucket: BUCKET
  })

  const second = await pullMailboxItems(db, {
    tags: [TAG],
    after: 1n,
    limit: 10,
    now
  })
  assert.deepEqual(
    second.items.map((item) => item.seq),
    [4n]
  )
  assert.equal(second.nextCursor, '4')
  assert.equal(second.truncated, false)

  const unknown = await pullMailboxItems(db, {
    tags: [sealedSenderBytesToBase64Url(new Uint8Array(32).fill(9))],
    now
  })
  assert.deepEqual(unknown.items, [])
  assert.equal(unknown.nextCursor, null)
  assert.equal(unknown.truncated, false)

  const bigPayload = 'A'.repeat(Math.ceil(((MAILBOX_MAX_PULL_BYTES + 10) * 4) / 3))
  const big = makeDb([
    {
      seq: 5n,
      recipientTag: TAG,
      kind: 'MESSAGE',
      payload: bigPayload,
      createdAtBucket: BUCKET,
      expiresAt: new Date(now.getTime() + 60_000)
    }
  ])
  const truncated = await pullMailboxItems(big.db, { tags: [TAG], now })
  assert.equal(truncated.items.length, 0)
  assert.equal(truncated.truncated, true)
  assert.equal(truncated.nextCursor, null)
})

test('mailbox pull tags: empty, bad, and over 32 rejected', () => {
  assert.deepEqual(validateMailboxPullTags([]), { ok: false, reason: 'empty_batch' })
  assert.deepEqual(validateMailboxPullTags(['short']), { ok: false, reason: 'bad_tag' })
  assert.deepEqual(
    validateMailboxPullTags(Array.from({ length: MAILBOX_MAX_TAGS_PER_PULL + 1 }, () => TAG)),
    { ok: false, reason: 'too_many_tags' }
  )
  assert.deepEqual(validateMailboxPullTags([TAG, TAG]), { ok: true, tags: [TAG] })
})

test('sealed mailbox route and table have no account/conversation/relay-tag lookups', () => {
  const route = readFileSync(new URL('../src/routes/mailbox.ts', import.meta.url), 'utf8')
  const schema = readFileSync(new URL('../prisma/schema.prisma', import.meta.url), 'utf8')
  const mailboxModel = schema.slice(
    schema.indexOf('model MailboxItem'),
    schema.indexOf('// Opaque mailbox delivery capability')
  )
  for (const forbidden of [
    'requireAuth',
    'resolveRoutingUser',
    'sendJsonToUser',
    'sendPushNotifications',
    'filterDeliveryRecipients',
    'blockedPairExists',
    'conversation.findUnique',
    'groupMailboxItem'
  ]) {
    assert.equal(route.includes(forbidden), false, `route must not call ${forbidden}`)
  }
  for (const column of ['conversationId', 'senderId', 'userId', 'senderPseudonym']) {
    assert.equal(mailboxModel.includes(column), false, `MailboxItem must not store ${column}`)
  }
  for (const column of ['recipientTag', 'kind', 'payload', 'createdAtBucket', 'expiresAt', 'seq']) {
    assert.ok(mailboxModel.includes(column), `MailboxItem must have ${column}`)
  }
  const credentialModel = schema.slice(
    schema.indexOf('model MailboxCredential'),
    schema.indexOf('model MailboxGrant')
  )
  for (const column of ['userId', 'conversationId', 'senderId', '@relation']) {
    assert.equal(
      credentialModel.includes(column),
      false,
      `MailboxCredential must not store ${column}`
    )
  }
  assert.ok(credentialModel.includes('tokenHash'))
  assert.match(
    route,
    /if \(!ppProof\) return res\.status\(403\)\.json\(\{ error: 'PP_PROOF_REQUIRED' \}\)/
  )
  assert.equal(route.includes('PP_SEND_REQUIRED'), false, 'sealed send proof is always required')
  assert.match(route, /MAILBOX_POST_DAILY_QUOTA/, 'per-handle daily quota is enforced')
  const reportRoute = readFileSync(new URL('../src/routes/reports.ts', import.meta.url), 'utf8')
  assert.match(reportRoute, /'\/reveal'/, 'recipient report-reveal route exists')
  assert.match(reportRoute, /createRevealedSenderReport/, 'reveal delegates to the verifier')
  const reportReveal = readFileSync(
    new URL('../src/utils/reportReveal.ts', import.meta.url),
    'utf8'
  )
  assert.match(reportReveal, /verifyRevealedSenderAssertion/, 'reveal verifies the test proof')
  const grantModel = schema.slice(
    schema.indexOf('model MailboxGrant'),
    schema.indexOf('model Authenticator')
  )
  for (const column of ['userId', 'conversationId', 'senderId', '@relation', 'epoch']) {
    assert.equal(grantModel.includes(column), false, `MailboxGrant must not store ${column}`)
  }
  assert.equal(/\btag\s/.test(grantModel), false, 'MailboxGrant must not store tag')
  assert.ok(grantModel.includes('tokenHash'))
  const issuanceRoute = readFileSync(
    new URL('../src/routes/mailboxCredential.ts', import.meta.url),
    'utf8'
  )
  for (const forbidden of ['resolveMembershipAccount', 'memberToken', 'conversationId', 'userId']) {
    assert.equal(
      issuanceRoute.includes(forbidden),
      false,
      `credential route must not use ${forbidden}`
    )
  }
  assert.match(
    issuanceRoute,
    /findUnique\(\{\s*where: \{ mailboxGrantHash: tokenHash \}/,
    'anonymous renewal resolves only the opaque grant hash, never an account'
  )
})
