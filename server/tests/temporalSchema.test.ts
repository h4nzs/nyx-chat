// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  bucketTemporalArgs,
  DERIVED_TIME_MODELS,
  TEMPORAL_BUCKETS,
  TEMPORAL_EXCEPTIONS
} from '../src/lib/temporalBuckets.js'

const SCHEMA = readFileSync(
  fileURLToPath(new URL('../prisma/schema.prisma', import.meta.url)),
  'utf8'
)

function dateTimeFieldsByModel(schema: string): Map<string, string[]> {
  const result = new Map<string, string[]>()
  for (const match of schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)) {
    const [, name, body] = match
    const fields = body
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.includes('DateTime') && !line.startsWith('//'))
      .map((line) => line.split(/\s+/)[0].replace(/\?$/, ''))
    result.set(name, fields)
  }
  return result
}

describe('peta bucket temporal vs schema.prisma', () => {
  const schemaFields = dateTimeFieldsByModel(SCHEMA)

  it('every mapped field is really a DateTime column', () => {
    for (const [model, fields] of Object.entries(TEMPORAL_BUCKETS)) {
      const actual = schemaFields.get(model)
      assert.ok(actual, `model ${model} not found in schema.prisma`)
      for (const { field } of fields) {
        assert.ok(
          actual.includes(field),
          `${model}.${field} is mapped for bucketing but is not a DateTime column`
        )
      }
    }
  })

  it('no DateTime column passes without a decision (field enumeration)', () => {
    const unclassified: string[] = []
    for (const [model, fields] of schemaFields) {
      if ((DERIVED_TIME_MODELS as readonly string[]).includes(model)) continue
      const mapped = new Set((TEMPORAL_BUCKETS[model] ?? []).map((entry) => entry.field))
      const exceptions = TEMPORAL_EXCEPTIONS[model] ?? {}
      for (const field of fields) {
        if (mapped.has(field)) continue
        if (exceptions[field]) continue
        unclassified.push(`${model}.${field}`)
      }
    }
    assert.deepEqual(
      unclassified,
      [],
      `undecided time columns: ${unclassified.join(', ')} — bucket them via TEMPORAL_BUCKETS or register them in TEMPORAL_EXCEPTIONS with a reason`
    )
  })

  it('time-derived models are not double-bucketed', () => {
    for (const model of DERIVED_TIME_MODELS) {
      assert.equal(
        TEMPORAL_BUCKETS[model],
        undefined,
        `${model} derives expiresAt in the route; truncating it here separates the TTL from createdAt`
      )
    }
  })

  it('every exception has a written reason', () => {
    for (const [model, entries] of Object.entries(TEMPORAL_EXCEPTIONS)) {
      for (const [field, reason] of Object.entries(entries)) {
        assert.ok(reason.length > 20, `${model}.${field} needs a readable reason`)
      }
    }
  })
})

describe('bucketTemporalArgs', () => {
  const NOW = new Date('2026-11-17T10:07:33.123Z')
  const bucketed = new Date('2026-11-17T10:00:00.000Z')

  it('create fills createdAt/updatedAt with truncated time', () => {
    const args = bucketTemporalArgs('User', 'create', { data: { usernameHash: 'h' } }, NOW) as {
      data: Record<string, Date>
    }
    assert.deepEqual(args.data.createdAt, bucketed)
    assert.deepEqual(args.data.updatedAt, bucketed)
    assert.equal(args.data.usernameHash, 'h')
  })

  it('caller-supplied values are also truncated, not left alone', () => {
    const explicit = new Date('2026-11-17T10:14:59.999Z')
    const args = bucketTemporalArgs(
      'Device',
      'create',
      { data: { lastActiveAt: explicit } },
      NOW
    ) as {
      data: Record<string, Date>
    }
    assert.deepEqual(args.data.lastActiveAt, bucketed)
  })

  it('update resets updatedAt (replaces @updatedAt)', () => {
    const args = bucketTemporalArgs('Conversation', 'update', { data: { messageSeq: 3 } }, NOW) as {
      data: Record<string, Date>
    }
    assert.deepEqual(args.data.updatedAt, bucketed)
  })

  it('expiresAt not named by the caller is not filled in', () => {
    const args = bucketTemporalArgs(
      'UserHiddenConversation',
      'create',
      { data: { expiresAt: new Date('2026-11-24T10:07:33.000Z') } },
      NOW
    ) as {
      data: Record<string, Date>
    }
    assert.deepEqual(args.data.expiresAt, new Date('2026-11-24T10:00:00.000Z'))

    const empty = bucketTemporalArgs('UserHiddenConversation', 'create', { data: {} }, NOW) as {
      data: Record<string, unknown>
    }
    assert.equal(empty.data.expiresAt, undefined)
  })

  it('createMany truncates every array row', () => {
    const args = bucketTemporalArgs(
      'PushSubscription',
      'createMany',
      { data: [{ endpoint: 'a' }, { endpoint: 'b' }] },
      NOW
    ) as {
      data: Array<Record<string, Date>>
    }
    assert.equal(args.data.length, 2)
    for (const row of args.data) assert.deepEqual(row.createdAt, bucketed)
  })

  it('upsert fills create and update with their respective modes', () => {
    const args = bucketTemporalArgs(
      'RefreshToken',
      'upsert',
      { where: { jti: 'j' }, create: { jti: 'j' }, update: { revokedAt: NOW } },
      NOW
    ) as { create: Record<string, Date>; update: Record<string, Date> }

    assert.deepEqual(args.create.createdAt, bucketed)
    assert.deepEqual(args.create.lastUsedAt, bucketed)
    assert.deepEqual(args.update.revokedAt, bucketed)
    assert.deepEqual(args.update.lastUsedAt, bucketed)
  })

  it('unmapped models and read operations are unchanged', () => {
    const read = { where: { id: 'x' } }
    assert.equal(bucketTemporalArgs('User', 'findMany', read, NOW), read)
    const other = { data: { v: 1 } }
    assert.equal(bucketTemporalArgs('Authenticator', 'create', other, NOW), other)
  })
})
