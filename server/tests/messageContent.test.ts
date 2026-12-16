// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeMessageContent, encodeMessageContent } from '../src/utils/messageContent.js'

test('USER: base64url ciphertext round-trips without changing the string', () => {
  const ciphertext = Buffer.from('hello nyx ciphertext').toString('base64url')
  const stored = encodeMessageContent(ciphertext, 'USER')
  assert.ok(stored instanceof Uint8Array)
  assert.equal(decodeMessageContent(stored, 'USER'), ciphertext)
})

test('USER: long base64url with internal padding still round-trips', () => {
  for (const size of [1, 2, 3, 4, 17, 1024, 8192]) {
    const ciphertext = Buffer.from(crypto.getRandomValues(new Uint8Array(size))).toString(
      'base64url'
    )
    assert.equal(decodeMessageContent(encodeMessageContent(ciphertext, 'USER'), 'USER'), ciphertext)
  }
})

test('SYSTEM: UTF-8 JSON is stored and read back as text', () => {
  const json = JSON.stringify({
    type: 'METADATA_UPDATED',
    encryptedMetadata: 'abc',
    note: 'ñ 漢字'
  })
  const stored = encodeMessageContent(json, 'SYSTEM')
  assert.equal(decodeMessageContent(stored, 'SYSTEM'), json)
})

test('NULL stays NULL and strings from the test fake are unchanged', () => {
  assert.equal(encodeMessageContent(null), null)
  assert.equal(encodeMessageContent(undefined), null)
  assert.equal(decodeMessageContent(null), null)
  assert.equal(decodeMessageContent('already-a-string', 'USER'), 'already-a-string')
})
