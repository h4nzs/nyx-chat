// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import {
  truncateToBucket,
  deviceActivityBucket,
  dayBucket,
  messageTimeBucket,
  DEVICE_ACTIVITY_BUCKET_MS,
  DAY_BUCKET_MS,
  MESSAGE_TIME_BUCKET_MS
} from '../src/utils/temporalBucket.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const readSchema = () => readFileSync(path.join(here, '../prisma/schema.prisma'), 'utf8')

function modelBody(schema: string, model: string): string {
  const match = schema.match(new RegExp(`model ${model} \\{([\\s\\S]*?)\\n\\}`))
  assert.ok(match, `model ${model} must exist`)
  return match[1]!
}

test('B4: truncateToBucket — floor deterministik', () => {
  const t = new Date('2026-10-08T12:34:56.789Z')
  const b = truncateToBucket(t, 60_000)
  assert.equal(b.toISOString(), '2026-10-08T12:34:00.000Z')
  assert.equal(
    truncateToBucket(new Date('2026-10-08T12:34:01.000Z'), 60_000).getTime(),
    truncateToBucket(new Date('2026-10-08T12:34:59.999Z'), 60_000).getTime()
  )
})

test('B4: deviceActivityBucket — multiples of 15 minutes & no more precision', () => {
  const t = new Date('2026-10-08T12:34:56.789Z')
  const b = deviceActivityBucket(t)
  assert.equal(b.getTime() % DEVICE_ACTIVITY_BUCKET_MS, 0, 'kelipatan bucket')
  assert.equal(b.toISOString(), '2026-10-08T12:30:00.000Z')
  assert.ok(t.getTime() - b.getTime() < DEVICE_ACTIVITY_BUCKET_MS)
})

test('B4: dayBucket — UTC midnight', () => {
  const b = dayBucket(new Date('2026-10-08T23:59:59.999Z'))
  assert.equal(b.toISOString(), '2026-10-08T00:00:00.000Z')
  assert.equal(b.getTime() % DAY_BUCKET_MS, 0)
})

test('B4 schema: User has lastActiveDay (daily bucket), not a precise lastActiveAt', () => {
  const user = modelBody(readSchema(), 'User')
  assert.match(user, /lastActiveDay\s+DateTime/, 'the daily bucket column exists')
  assert.doesNotMatch(user, /^\s*lastActiveAt\s+\S/m, 'old precision column removed')
  assert.match(user, /@@index\(\[autoDestructDays, lastActiveDay\]\)/, 'the index is adjusted')
})

test('B4 wiring: sweepers & auth use bucket columns/utilities', () => {
  const cleanup = readFileSync(path.join(here, '../src/jobs/cleanup.ts'), 'utf8')
  assert.match(cleanup, /lastActiveDay/, "the dead man's switch uses a daily bucket")
  assert.doesNotMatch(cleanup, /lastActiveAt/, 'no longer touches the precision column')

  const sweeper = readFileSync(path.join(here, '../src/jobs/systemSweeper.ts'), 'utf8')
  assert.match(sweeper, /runCleanup\(/, 'the sweeper uses the shared policy, not a copy')

  const auth = readFileSync(path.join(here, '../src/routes/auth.ts'), 'utf8')
  assert.doesNotMatch(
    auth,
    /lastActiveAt:\s*new Date\(\)/,
    'device writes use a bucket, not new Date()'
  )
  assert.match(auth, /lastActiveAt:\s*deviceActivityBucket\(\)/, 'device activity di-bucket')
  assert.match(auth, /lastActiveDay:\s*dayBucket\(\)/, 'user activity bucketed daily')
})

test('B3: messageTimeBucket — 15-minute multiple & derived expiresAt is consistent', () => {
  const t = new Date('2026-10-08T12:47:33.000Z')
  const b = messageTimeBucket(t)
  assert.equal(b.getTime() % MESSAGE_TIME_BUCKET_MS, 0)
  assert.equal(b.toISOString(), '2026-10-08T12:45:00.000Z')
  const ttlMs = 14 * 24 * 60 * 60 * 1000
  const expiresAt = new Date(b.getTime() + ttlMs)
  assert.equal(expiresAt.getTime() - ttlMs, b.getTime())
})

test('B3 wiring: the message path uses messageTimeBucket, not new Date() for createdAt', () => {
  const rest = readFileSync(path.join(here, '../src/routes/messages.ts'), 'utf8')
  assert.match(rest, /createdAt: messageAt/, 'REST uses coarse createdAt')
})

test('B5 schema: ALL ids NON-time-ordered (uuid, no cuid left)', () => {
  const schema = readSchema()
  const message = modelBody(schema, 'Message')
  assert.match(message, /id\s+String\s+@id\s+@default\(uuid\(\)\)/, 'Message.id uuid')
  for (const model of [
    'User',
    'Conversation',
    'Device',
    'ReceiptBatch',
    'SessionKey',
    'RefreshToken',
    'PushSubscription',
    'PreKeyPage',
    'UserHiddenConversation',
    'BlockedUser'
  ]) {
    assert.match(modelBody(schema, model), /@default\(uuid\(\)\)/, `${model}.id uuid`)
  }
  assert.doesNotMatch(schema, /@default\(cuid\(\)\)/, 'no time-ordered cuid may remain (D11)')
})

test('[docs/44 A] ReceiptBatch.createdAt is bucketed, expiresAt is derived', () => {
  const schema = readSchema()
  const batch = modelBody(schema, 'ReceiptBatch')
  assert.doesNotMatch(
    batch,
    /createdAt\s+DateTime\s+@default\(now\(\)\)/,
    'createdAt filled explicitly'
  )
  assert.match(
    batch,
    /expiresAt\s+DateTime\s*$/m,
    'expiresAt has no default (derived in the route)'
  )

  const routes = readFileSync(path.join(here, '../src/routes/messages.ts'), 'utf8')
  assert.match(routes, /createdAt = messageTimeBucket\(\)/, 'route writes a coarse createdAt')
  assert.match(
    routes,
    /expiresAt: receiptExpiry\(createdAt\)/,
    'expiry derives from the bucketed time'
  )
})

test('[43.16.3] Story keeps a coarse createdAt; view-once state has no timestamps', () => {
  const schema = readSchema()
  const story = modelBody(schema, 'Story')
  assert.match(story, /^\s*createdAt\s+DateTime\s*$/m, 'Story.createdAt is written explicitly')
  assert.doesNotMatch(
    story,
    /createdAt\s+DateTime\s+@default\(now\(\)\)/,
    'the precise default is gone'
  )

  const stories = readFileSync(path.join(here, '../src/routes/stories.ts'), 'utf8')
  assert.match(
    stories,
    /const createdAt = messageTimeBucket\(\)/,
    'Story.createdAt uses the bucket'
  )
  assert.match(
    stories,
    /createdAt\.getTime\(\) \+ 24 \* 60 \* 60 \* 1000/,
    'expiresAt derives from the same coarse time'
  )

  assert.doesNotMatch(
    schema,
    /model MessageViewOnceRecipient/,
    'docs/44 C moved this state to Redis'
  )
  assert.doesNotMatch(
    schema,
    /model MessageViewOnceOpen/,
    'no per-reader rows are stored in Postgres'
  )
  const viewOnce = readFileSync(path.join(here, '../src/utils/viewOnceState.ts'), 'utf8')
  assert.doesNotMatch(viewOnce, /openedAt|createdAt/, 'no arrival timestamp survives the move')
})

test('B5 wiring: SYSTEM metadata ids no longer use Date.now()', () => {
  const wt = readFileSync(path.join(here, '../src/network/realtimeHandlers.ts'), 'utf8')
  assert.doesNotMatch(wt, /msg_sys_meta_\$\{Date\.now\(\)\}/, 'old time-ordered ids removed')
  assert.match(wt, /sys_meta_\$\{crypto\.randomUUID\(\)\}/, 'random id (non-time-ordered)')
})
