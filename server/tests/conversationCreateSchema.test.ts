// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import {
  addParticipantsBodySchema,
  createConversationBodySchema,
  missingDeliveryTokens,
  removeParticipantBodySchema,
  updateConversationDetailsBodySchema
} from '../src/utils/conversationSchemas.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (p: string) => readFileSync(path.join(here, p), 'utf8')

const PEER = '11111111-1111-1111-1111-111111111111'
const DELIVERY_TOKEN = 'A'.repeat(43)
const ADMIN_HASH = 'a'.repeat(64)

const clientBody = {
  userIds: [PEER],
  isGroup: true,
  encryptedMetadata: null,
  deliveryTokens: { [PEER]: DELIVERY_TOKEN },
  adminSecretHash: ADMIN_HASH
}

const validGroupMetadata = JSON.stringify({
  v: 2,
  kind: 'group_metadata',
  sigV: 2,
  chainId: 'chain-1',
  ct: 'c'.repeat(43),
  signature: 's'.repeat(43),
  senderDeviceKey: 'device-key',
  senderKeyId: 'sender-key-id'
})

test('PUT /details: rejects null, empty, oversized, and non-envelope metadata', () => {
  const parsed = updateConversationDetailsBodySchema.parse({
    encryptedMetadata: validGroupMetadata
  })
  assert.equal(parsed.encryptedMetadata, validGroupMetadata)
  for (const bad of [
    null,
    '',
    'x'.repeat(512 * 1024 + 1),
    'random garbage',
    JSON.stringify({ v: 2, kind: 'group_metadata' })
  ]) {
    assert.throws(
      () => updateConversationDetailsBodySchema.parse({ encryptedMetadata: bad }),
      'invalid encryptedMetadata must not reach Prisma'
    )
  }
  assert.throws(
    () => updateConversationDetailsBodySchema.parse({}),
    'missing encryptedMetadata rejected'
  )
})

test('POST /conversations: adminSecretHash SURVIVES parse (zod strip regression)', () => {
  const parsed = createConversationBodySchema.parse(clientBody) as Record<string, unknown>
  assert.equal(
    parsed.adminSecretHash,
    ADMIN_HASH,
    'adminSecretHash must reach the handler — zod drops keys not in the schema'
  )
})

test('POST /conversations: every key read by the handler is in the schema', () => {
  const parsed = createConversationBodySchema.parse(clientBody) as Record<string, unknown>
  for (const key of [
    'userIds',
    'isGroup',
    'encryptedMetadata',
    'deliveryTokens',
    'adminSecretHash'
  ]) {
    assert.ok(key in parsed, `${key} missing after parse (the handler reads it from req.body)`)
  }
  assert.equal(parsed.encryptedMetadata, null, 'null (a group with no initial metadata) is kept')
})

test('POST /conversations: encryptedMetadata must be null or a valid signed envelope', () => {
  assert.doesNotThrow(() => createConversationBodySchema.parse(clientBody))
  assert.doesNotThrow(() =>
    createConversationBodySchema.parse({ ...clientBody, encryptedMetadata: validGroupMetadata })
  )
  for (const bad of ['', 'garbage', 'x'.repeat(512 * 1024 + 1), JSON.stringify({ v: 2 })])
    assert.throws(
      () => createConversationBodySchema.parse({ ...clientBody, encryptedMetadata: bad }),
      'invalid create metadata must not reach Prisma'
    )
})

test('add participants: targetRecipients allows the full roster size, not the invite cap', () => {
  const targetRecipients = Array.from({ length: 100 }, (_, i) => `user-${i}`)
  const parsed = addParticipantsBodySchema.parse({ userIds: [PEER], targetRecipients })
  assert.equal(parsed.targetRecipients?.length, 100)
  assert.doesNotThrow(() => removeParticipantBodySchema.parse(undefined))
  assert.throws(() => removeParticipantBodySchema.parse({ targetRecipients: ['x'.repeat(65)] }))
})

test('participant routes cap the group, filter recipients, and validate leave bodies', () => {
  const src = read('../src/routes/conversations.ts')
  assert.match(src, /memberCount \+ requestedUserIds\.length > MAX_CONVERSATION_PARTICIPANTS/)
  const addRoute = src.slice(
    src.search(/router\.post\(\s*'\/:id\/participants'/),
    src.search(/router\.delete\(\s*'\/:id\/participants\/:userId'/)
  )
  assert.match(addRoute, /filterConversationMembers\(/, 'add notifications only reach members')
  const kickStart = src.search(/router\.delete\(\s*'\/:id\/participants\/:userId'/)
  const leaveStart = src.search(/router\.delete\(\s*'\/:id\/leave'/)
  const groupStart = src.search(/router\.delete\(\s*'\/:id\/group'/)
  const kickRoute = src.slice(kickStart, leaveStart)
  assert.match(kickRoute, /filterConversationMembers\(/, 'kick notifications only reach members')
  const leaveRoute = src.slice(leaveStart, groupStart)
  assert.match(leaveRoute, /zodValidate\(\{\s*body:\s*removeParticipantBodySchema\s*\}\)/)
  assert.match(leaveRoute, /filterConversationMembers\(/, 'leave notifications only reach members')
  const purge = src.slice(
    src.indexOf('async function purgeGroupConversation'),
    src.indexOf('router.post(', src.indexOf('async function purgeGroupConversation'))
  )
  assert.ok(
    purge.indexOf('prisma.conversation.delete') < purge.indexOf('revokeMailboxForRows'),
    'the conversation row is removed before its mailbox grants, so a failed delete keeps access intact'
  )
})

test('POST /conversations: a request without adminSecretHash still passes the schema', () => {
  const parsed = createConversationBodySchema.parse({
    userIds: [PEER],
    isGroup: true,
    encryptedMetadata: null
  }) as Record<string, unknown>
  assert.equal(parsed.adminSecretHash, undefined)
  assert.equal(parsed.isGroup, true)

  const direct = createConversationBodySchema.parse({ userIds: [PEER] }) as Record<string, unknown>
  assert.deepEqual(direct.userIds, [PEER])
})

test('POST /conversations: foreign keys & invalid payloads are still rejected/dropped', () => {
  const parsed = createConversationBodySchema.parse({
    ...clientBody,
    adminSecret: ADMIN_HASH
  }) as Record<string, unknown>
  assert.ok(
    !('adminSecret' in parsed),
    'unknown keys are dropped (the schema is not a passthrough)'
  )

  assert.throws(
    () => createConversationBodySchema.parse({ ...clientBody, userIds: [] }),
    'empty userIds rejected'
  )
  assert.throws(
    () =>
      createConversationBodySchema.parse({
        ...clientBody,
        deliveryTokens: { [PEER]: 'short' }
      }),
    'an invite token that is not 43-char base64url is rejected'
  )
  assert.throws(
    () =>
      createConversationBodySchema.parse({
        ...clientBody,
        deliveryTokens: { [PEER]: 123 }
      }),
    'non-string token values rejected'
  )

  // A 1 MB body must not become thousands of upserts or events.
  assert.throws(
    () =>
      createConversationBodySchema.parse({
        ...clientBody,
        userIds: Array.from({ length: 501 }, (_, i) => `user${i}`)
      }),
    'userId list over 500 rejected'
  )
  assert.throws(
    () =>
      createConversationBodySchema.parse({
        ...clientBody,
        userIds: ['../../etc/passwd']
      }),
    'the userId shape is validated'
  )
})

test('POST /conversations: a user without a delivery token is rejected before writes/events', () => {
  const all = ['creator', PEER]
  assert.deepEqual(missingDeliveryTokens(all, { [PEER]: DELIVERY_TOKEN }), ['creator'])
  assert.deepEqual(
    missingDeliveryTokens(all, { creator: DELIVERY_TOKEN, [PEER]: DELIVERY_TOKEN }),
    []
  )
  assert.deepEqual(
    missingDeliveryTokens([PEER, PEER], undefined),
    [PEER],
    'userId list is deduped so one user is not written twice'
  )
})

test('POST /conversations: the route uses the shared schema (wiring tested)', () => {
  const src = read('../src/routes/conversations.ts')
  assert.match(
    src,
    /zodValidate\(\{\s*body:\s*createConversationBodySchema\s*\}\)/,
    'the route uses createConversationBodySchema, not an inline definition'
  )
  assert.match(
    src,
    /req\.body\.adminSecretHash/,
    'the handler still reads adminSecretHash from req.body (schema↔handler pair)'
  )
  assert.doesNotMatch(
    src,
    /const ConversationSchema = z\.object/,
    'local non-passthrough schemas must not return to the route'
  )
})
