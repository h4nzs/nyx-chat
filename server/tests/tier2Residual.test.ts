// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import { clearAtRestSecretCacheForTests, sealAtRest } from '../src/utils/atRestSecrets.js'
import {
  resolveRepliedToId,
  toRawServerMessage,
  type PrismaMessageInput
} from '../src/utils/mappers.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (p: string) => readFileSync(path.join(here, p), 'utf8')

function modelBody(schema: string, model: string): string {
  const match = schema.match(new RegExp(`model ${model} \\{([\\s\\S]*?)\\n\\}`))
  assert.ok(match, `model ${model} must exist`)
  return match[1]!
}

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

test('2.2: repliedToId sealed round-trip; plaintext not recognized', async () => {
  await withPepper('test-pepper-reply', async () => {
    const original = 'msg_abc123'
    const sealed = await sealAtRest(original)
    assert.notEqual(sealed, original, 'the stored value is not the original id')
    assert.equal(
      await resolveRepliedToId(sealed),
      original,
      'the server opens it back to the original id'
    )
    assert.equal(
      await resolveRepliedToId('msg_plaintext'),
      null,
      'plaintext (pre-seal) is no longer treated as an id'
    )
    assert.equal(await resolveRepliedToId(null), null)
    assert.equal(await resolveRepliedToId(undefined), null)
  })
})

test('2.2: the mapper NEVER sends the stored repliedToId value to the client', () => {
  const base: PrismaMessageInput = {
    id: 'm1',
    conversationId: 'c1',
    senderId: null,
    content: 'x',
    createdAt: '2026-10-08T00:00:00.000Z'
  }
  assert.equal(toRawServerMessage({ ...base, repliedToId: 'SEALED_VALUE' }).repliedToId, undefined)
})

test('2.2 wiring: old REST message router and table are gone; helper remains', () => {
  const app = read('../src/app.ts')
  assert.doesNotMatch(app, /routes\/messages|'\/api\/messages'/, 'old router is gone')
  const schema = read('../prisma/schema.prisma')
  assert.doesNotMatch(schema, /model Message\b/, 'Message table is gone')

  const mappers = read('../src/utils/mappers.ts')
  assert.match(mappers, /export async function resolveRepliedToId/, 'helper resolve ada')
})

test('2.4: prekey pages carry no timestamp column; claims are ordered by startKeyId', () => {
  const page = modelBody(read('../prisma/schema.prisma'), 'PreKeyPage')
  assert.doesNotMatch(page, /^\s*createdAt\s+\S/m, 'arrival time is not stored')

  const claim = read('../src/utils/preKeyPage.ts')
  assert.match(claim, /ORDER BY "startKeyId" ASC/, 'consumption order uses startKeyId')
  assert.doesNotMatch(
    claim,
    /ORDER BY "createdAt" ASC[\s\S]{0,80}FOR UPDATE/,
    'does not order by createdAt'
  )
  assert.match(claim, /DELETE FROM "PreKeyPage"/, 'an exhausted page is deleted atomically')
  assert.doesNotMatch(
    read('../src/routes/keys.ts'),
    /"OneTimePreKey"/,
    'the old per-key model is no longer used'
  )
})

test('2.3: Authenticator.counter is kept ON PURPOSE (WebAuthn cloning detection)', () => {
  const auth = modelBody(read('../prisma/schema.prisma'), 'Authenticator')
  assert.match(auth, /counter\s+BigInt/, 'the counter is still there')
})
