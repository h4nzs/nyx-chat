// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { DERIVED_TIME_MODELS, TEMPORAL_BUCKETS } from '../src/lib/temporalBuckets.js'
import {
  auditCrossConversationTags,
  auditDumpComprehensive,
  auditDumpForIdentityLeaks,
  auditPassed,
  auditResidualPlaintextEdges,
  auditTemporalBuckets,
  parseDumpTimestamp,
  auditRedisArtifacts,
  columnValues,
  formatAuditReport,
  leakedSecrets,
  parseCopySections,
  unescapePgValue
} from '../src/utils/dumpAudit.js'

const ALICE = '11111111-1111-4111-8111-111111111111'
const BOB = '22222222-2222-4222-8222-222222222222'
const MSG = '33333333-3333-4333-8333-333333333333'
const SEAL_ALICE = 'c2VhbGVkLWJ5dGVzLWZvci1hbGljZQ'
const SEAL_MSG = 'c2VhbGVkLWJ5dGVzLWZvci1tZXNzYWdl'
const HASH = 'a'.repeat(64)

const CLEAN_DUMP = `--
-- PostgreSQL database dump
--

COPY public."User" (id) FROM stdin;
${ALICE}
${BOB}
\\.


COPY public."Device" (id, "userId", name, "nameSealed", "installationTag") FROM stdin;
dev-1\t${ALICE}\tChrome on macOS\t${SEAL_ALICE}\tdeadbeef
\\.

COPY public."Conversation" (id) FROM stdin;
conv-1
\\.


COPY public."GroupState" ("conversationId", "authSecret") FROM stdin;
conv-1\t${HASH}
\\.

COPY public."Message" (id, "conversationId", "senderId", replied_to_id, "deleteSecret") FROM stdin;
${MSG}\tconv-1\t\\N\t\t${HASH}
\\.

COPY public."ReceiptBatch" (id, "conversationId", "readerTag", ciphertext) FROM stdin;
st-1\tconv-1\t${HASH}\topaque-receipt
\\.

COPY public."UserHiddenConversation" (id, "userId", "conversationId", "tokenHash", "tokenEpoch", "expiresAt", "readerTag") FROM stdin;
m-1\t${SEAL_ALICE}\tconv-1\t${HASH}\t0\t2026-01-01T00:00:00Z\ttag-a1
\\.

COPY public."GroupMailboxItem" (id, "conversationId", tag) FROM stdin;
box-1\tconv-1\ttag-a1
\\.

COPY public."Story" (id, "authorTag") FROM stdin;
story-1\t${SEAL_ALICE}
\\.

COPY public."BlockedUser" (id, "blockerTag", "blockedTag") FROM stdin;
blk-1\t${SEAL_ALICE}\t${SEAL_MSG}
\\.

COPY public."PushSubscription" (id, "endpointSealed") FROM stdin;
push-1\t${SEAL_MSG}
\\.
`

const LEAKY_DUMP = CLEAN_DUMP.replace(`st-1\tconv-1\t${HASH}`, `st-1\tconv-1\t${ALICE}`)
  .replace(`m-1\t${SEAL_ALICE}`, `m-1\t${ALICE}`)
  .replace(`${MSG}\tconv-1\t\\N`, `${MSG}\tconv-1\t${BOB}`)
  .replace(`conv-1\t${HASH}`, `conv-1\tplaintext-auth-secret`)

const CTX = {
  userIds: [ALICE, BOB],
  messageIds: [MSG],
  deviceNames: ['Chrome on macOS'],
  pushEndpoints: ['https://fcm.googleapis.com/send/abc']
}

test('parseCopySections: reads tables, columns (no quotes), rows & NULL', () => {
  const sections = parseCopySections(CLEAN_DUMP)
  const tables = sections.map((s) => s.table).sort()
  assert.deepEqual(tables, [
    'BlockedUser',
    'Conversation',
    'Device',
    'GroupMailboxItem',
    'GroupState',
    'Message',
    'PushSubscription',
    'ReceiptBatch',
    'Story',
    'User',
    'UserHiddenConversation'
  ])

  const device = sections.find((s) => s.table === 'Device')!
  assert.deepEqual(device.columns, ['id', 'userId', 'name', 'nameSealed', 'installationTag'])
  assert.equal(device.rows.length, 1)
  assert.equal(device.rows[0]![3], SEAL_ALICE)
})

test('unescapePgValue: NULL sentinel + escape TAB/backslash', () => {
  assert.equal(unescapePgValue('\\N'), '\0NULL\0')
  assert.equal(unescapePgValue('a\\tb'), 'a\tb')
  assert.equal(unescapePgValue('a\\\\b'), 'a\\b')
  assert.equal(unescapePgValue('plain'), 'plain')
})

test('columnValues: skips NULL, takes existing column values', () => {
  const sections = parseCopySections(CLEAN_DUMP)
  assert.deepEqual(columnValues(sections, 'Device', 'nameSealed'), [SEAL_ALICE], 'column readable')
  assert.deepEqual(columnValues(sections, 'Nope', 'id'), [], 'missing table → empty')
  assert.deepEqual(columnValues(sections, 'User', 'missing'), [], 'missing column → empty')
})

test('clean dump audit → PASS (no false positive)', () => {
  const findings = auditDumpForIdentityLeaks(CLEAN_DUMP, CTX)
  assert.equal(auditPassed(findings), true, formatAuditReport(findings))
  assert.equal(findings.length, 12)
})

test('leaking dump audit → FAIL, exactly on the leaking column', () => {
  const findings = auditDumpForIdentityLeaks(LEAKY_DUMP, CTX)
  assert.equal(auditPassed(findings), false)

  const failed = findings
    .filter((f) => !f.ok)
    .map((f) => f.rule)
    .sort()
  assert.deepEqual(failed, [
    'GroupState.authSecret-hashed',
    'Message.senderId',
    'ReceiptBatch.readerTag',
    'UserHiddenConversation.userId'
  ])
})

test('reply edge audit: replied_to_id sealed, not the original message id', () => {
  const dump = CLEAN_DUMP.replace(`\\N\t\t${HASH}`, `\\N\t${MSG}\t${HASH}`)
  const findings = auditDumpForIdentityLeaks(dump, CTX)
  const reply = findings.find((f) => f.rule === 'Message.replied_to_id')!
  assert.equal(reply.ok, false, 'the original message id in the reply edge must be caught')
})

test('parseCopySections: an EMPTY table does not swallow the next table', () => {
  const dump = `COPY public."Empty" (id) FROM stdin;
\\.

COPY public."ReceiptBatch" (id, "readerTag") FROM stdin;
st-1\t${ALICE}
\\.

COPY public."AlsoEmpty" (id) FROM stdin;
\\.

COPY public."User" (id) FROM stdin;
u-1
\\.
`
  const sections = parseCopySections(dump)
  assert.deepEqual(
    sections.map((s) => `${s.table}:${s.rows.length}`),
    ['Empty:0', 'ReceiptBatch:1', 'AlsoEmpty:0', 'User:1']
  )
  assert.deepEqual(columnValues(sections, 'ReceiptBatch', 'readerTag'), [ALICE])
})

test('audit: a leak AFTER an empty table is still caught', () => {
  const dump = `COPY public."Empty" (id) FROM stdin;
\\.

COPY public."Message" (id, "conversationId", "senderId", replied_to_id, "deleteSecret") FROM stdin;
m-1\tconv-1\t${BOB}\t\\N\t${HASH}
\\.
`
  const findings = auditDumpForIdentityLeaks(dump, CTX)
  const sender = findings.find((f) => f.rule === 'Message.senderId')!
  assert.equal(
    sender.ok,
    false,
    'a raw userId in Message.senderId must FAIL even after an empty table'
  )
})

test('anti-vacuum audit: target column absent from the dump → FAIL, not green', () => {
  const findings = auditDumpForIdentityLeaks(CLEAN_DUMP, CTX)
  const vacuous = findings.filter((f) => !f.ok)
  assert.deepEqual(vacuous, [], 'a clean dump must have no failing findings')

  const partial = CLEAN_DUMP.split('\n\n')
    .filter(
      (block) =>
        !block.includes('COPY public."Story"') && !block.includes('COPY public."BlockedUser"')
    )
    .join('\n\n')
  const partialFindings = auditDumpForIdentityLeaks(partial, CTX)
  assert.equal(auditPassed(partialFindings), false)
  assert.deepEqual(
    partialFindings
      .filter((f) => !f.ok)
      .map((f) => f.rule)
      .sort(),
    ['BlockedUser.blockedTag', 'BlockedUser.blockerTag', 'Story.authorTag']
  )
})

test('parse failure audit → dump-parseable finding FAILS (not silently passed)', () => {
  const findings = auditDumpForIdentityLeaks('-- comments only, no COPY\n', CTX)
  assert.equal(auditPassed(findings), false)
  assert.equal(findings[0]!.rule, 'dump-parseable')
})

test('leakedSecrets: only matching values, no false duplicates', () => {
  const sections = parseCopySections(LEAKY_DUMP)
  assert.deepEqual(leakedSecrets(sections, 'ReceiptBatch', 'readerTag', [ALICE, BOB]), [ALICE])
  assert.deepEqual(
    leakedSecrets(sections, 'Story', 'authorTag', [ALICE]),
    [],
    'sealed authorTag is safe'
  )
  assert.deepEqual(leakedSecrets(sections, 'Story', 'authorTag', []), [], 'no secrets → no claim')
})

test('auditRedisArtifacts: keys & member SETs must not contain userId', () => {
  const clean = auditRedisArtifacts(
    [`active_device:${'f'.repeat(64)}`, 'online_users'],
    ['f'.repeat(64), 'deadbeef'],
    [ALICE]
  )
  assert.equal(auditPassed(clean), true, formatAuditReport(clean))

  const leaky = auditRedisArtifacts(
    [`active_device:${ALICE}`, 'linking_token:x'],
    [ALICE, 'tag-1'],
    [ALICE]
  )
  assert.equal(auditPassed(leaky), false)
  assert.deepEqual(
    leaky.filter((f) => !f.ok).map((f) => f.rule),
    ['redis.key-names', 'redis.set-members']
  )
})

function deviceTimestampDump(overrides: Record<string, string> = {}): string {
  const fields = TEMPORAL_BUCKETS.Device!
  const columns = fields.map(({ field }) => `"${field}"`).join(', ')
  const values = fields.map(({ field }) => overrides[field] ?? '2026-11-17 10:00:00+00').join('\t')
  return `COPY public."Device" (id, ${columns}) FROM stdin;\ndev-1\t${values}\n\\.\n`
}

test('parseDumpTimestamp: pg_dump format, timezone offset, and garbage', () => {
  const base = Date.UTC(2026, 10, 17, 10, 0, 0)
  assert.equal(parseDumpTimestamp('2026-11-17 10:00:00+00'), base)
  assert.equal(parseDumpTimestamp('2026-11-17T10:00:00Z'), base)
  assert.equal(parseDumpTimestamp('2026-11-17 10:00:00.000'), base, 'no offset = UTC')
  assert.equal(parseDumpTimestamp('2026-11-17 15:30:00+0530'), base, 'offset +05:30 dihormati')
  assert.equal(parseDumpTimestamp('2026-11-17 03:00:00-07'), base, 'offset negatif dihormati')
  assert.equal(parseDumpTimestamp('2026-11-17 10:07:33.123456+00'), base + 7 * 60_000 + 33_123)
  assert.equal(parseDumpTimestamp('bukan-timestamp'), null)
})

test('auditTemporalBuckets: values at the bucket boundary PASS', () => {
  const findings = auditTemporalBuckets(parseCopySections(deviceTimestampDump()))
  const failed = findings.filter((f) => !f.ok)
  assert.deepEqual(
    failed.map((f) => f.rule),
    [],
    `no findings allowed: ${JSON.stringify(failed)}`
  )
  assert.ok(
    findings.some((f) => f.rule === 'Device.createdAt-bucket'),
    'the Device column is really checked'
  )
})

test('auditTemporalBuckets: leaking second precision is detected as FAIL', () => {
  const field = TEMPORAL_BUCKETS.Device![0]!.field
  const findings = auditTemporalBuckets(
    parseCopySections(deviceTimestampDump({ [field]: '2026-11-17 10:07:33+00' }))
  )
  const failed = findings.filter((f) => !f.ok)
  assert.deepEqual(
    failed.map((f) => f.rule),
    [`Device.${field}-bucket`]
  )
  assert.match(failed[0]!.detail, /NOT on the .* bucket boundary/)
})

test('auditTemporalBuckets: table exists but time column missing → CANNOT verify', () => {
  const findings = auditTemporalBuckets(
    parseCopySections('COPY public."Device" (id) FROM stdin;\ndev-1\n\\.\n')
  )
  const failed = findings.filter((f) => !f.ok)
  assert.ok(failed.length > 0, 'an absent column must not be treated as safe')
  assert.match(failed[0]!.detail, /CANNOT be verified/)
})

test('auditTemporalBuckets: derived models must not be double-bucketed', () => {
  const findings = auditTemporalBuckets(parseCopySections(deviceTimestampDump()))
  for (const model of DERIVED_TIME_MODELS) {
    const finding = findings.find((f) => f.rule === `${model}-derived-time`)!
    assert.equal(finding.ok, true, `${model} not in the bucket map`)
  }
})

test('auditResidualPlaintextEdges: userId may only appear in residual edges', () => {
  const allowed = `COPY public."Device" (id, "userId") FROM stdin;\ndev-1\t${ALICE}\n\\.\n`
  const ok = auditResidualPlaintextEdges(parseCopySections(allowed), [ALICE])
  assert.equal(ok[0]!.ok, true, ok[0]!.detail)

  const leaky = allowed + `COPY public."SessionKey" (id, "userId") FROM stdin;\nsk-1\t${BOB}\n\\.\n`
  const bad = auditResidualPlaintextEdges(parseCopySections(leaky), [ALICE, BOB])
  assert.equal(bad[0]!.ok, false)
  assert.match(bad[0]!.detail, /SessionKey\.userId/)
})

function scopedTagDump(rows: Array<[string, string, string]>): string {
  const body = rows
    .map(
      ([id, conversationId, readerTag]) =>
        `${id}\t${SEAL_ALICE}\t${conversationId}\t${HASH}\t0\t2026-01-01T00:00:00Z\t${readerTag}`
    )
    .join('\n')
  return `
COPY public."UserHiddenConversation" (id, "userId", "conversationId", "tokenHash", "tokenEpoch", "expiresAt", "readerTag") FROM stdin;
${body}
\\.
`
}

test('cross-conversation tags: one tag value per conversation passes', () => {
  const dump = scopedTagDump([
    ['m-1', 'conv-1', 'tag-a1'],
    ['m-2', 'conv-2', 'tag-b2']
  ])
  const finding = auditCrossConversationTags(dump).find(
    (f) => f.rule === 'UserHiddenConversation.readerTag-scoped'
  )
  assert.ok(finding)
  assert.equal(finding.ok, true, finding.detail)
})

test('cross-conversation tags: the same tag in two conversations FAILS (link)', () => {
  const dump = scopedTagDump([
    ['m-1', 'conv-1', 'same-tag'],
    ['m-2', 'conv-2', 'same-tag']
  ])
  const finding = auditCrossConversationTags(dump).find(
    (f) => f.rule === 'UserHiddenConversation.readerTag-scoped'
  )
  assert.ok(finding)
  assert.equal(finding.ok, false, 'the same value in two conversations is a link')
  assert.match(finding.detail, /more than one conversation/)
})

test('cross-conversation tags: missing column is UNVERIFIABLE, never a pass', () => {
  const findings = auditCrossConversationTags(
    'COPY public."Story" (id) FROM stdin;\nstory-1\n\\.\n'
  )
  const scoped = findings.find((f) => f.rule === 'UserHiddenConversation.readerTag-scoped')
  assert.ok(scoped)
  assert.equal(scoped.ok, false)
})

test('auditDumpComprehensive: runs identity + time buckets + residual edges', () => {
  const findings = auditDumpComprehensive(CLEAN_DUMP + deviceTimestampDump(), CTX)
  const rules = findings.map((f) => f.rule)
  assert.ok(rules.includes('Message.senderId'), 'the identity check runs too')
  assert.ok(
    rules.some((rule) => rule.startsWith('Device.') && rule.endsWith('-bucket')),
    'time buckets also run'
  )
  assert.ok(rules.includes('residual-edges'), 'the residual edges run too')
  assert.deepEqual(
    findings.filter((f) => !f.ok && !f.rule.endsWith('-bucket')).map((f) => f.rule),
    []
  )
  assert.equal(findings.find((f) => f.rule === 'residual-edges')!.ok, true)
})
