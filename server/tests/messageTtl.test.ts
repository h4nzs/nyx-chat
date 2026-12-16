// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test'
import assert from 'node:assert/strict'
import { MAX_MESSAGE_TTL_SECONDS, MessageSendPayloadSchema } from '@nyx/shared'

const base = { conversationId: 'conv-1', content: 'ciphertext' }

function inSeconds(seconds: number): string {
  return new Date(Date.now() + seconds * 1000).toISOString()
}

test('expiresAt within 14 days is accepted', () => {
  const parsed = MessageSendPayloadSchema.parse({
    ...base,
    expiresAt: inSeconds(MAX_MESSAGE_TTL_SECONDS - 60)
  })
  assert.ok(parsed.expiresAt)
})

test('expiresAt beyond 14 days is rejected', () => {
  assert.throws(
    () =>
      MessageSendPayloadSchema.parse({
        ...base,
        expiresAt: inSeconds(MAX_MESSAGE_TTL_SECONDS + 60)
      }),
    /maximum TTL/
  )
})

test('invalid expiresAt is rejected; an old date is still valid', () => {
  assert.throws(() => MessageSendPayloadSchema.parse({ ...base, expiresAt: 'not-a-date' }))
  assert.ok(
    MessageSendPayloadSchema.parse({ ...base, expiresAt: '2000-01-01T00:00:00.000Z' }).expiresAt
  )
})

test('targetRecipients uses a valid id shape', () => {
  assert.throws(
    () =>
      MessageSendPayloadSchema.parse({
        ...base,
        targetRecipients: ['../../etc/passwd']
      }),
    'oddly shaped ids are rejected'
  )
  assert.deepEqual(
    MessageSendPayloadSchema.parse({
      ...base,
      targetRecipients: ['11111111-1111-4111-8111-111111111111']
    }).targetRecipients,
    ['11111111-1111-4111-8111-111111111111']
  )
})
