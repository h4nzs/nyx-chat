// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ENCRYPTED_KEYS_MAX_LENGTH,
  validateEncryptedPrivateKeysPayload,
  toEncryptedPrivateKeyPatch
} from '../src/utils/encryptedKeysSync.js'

test('valid payload (base64 bundle) accepted as-is', () => {
  const bundle = 'eyJ2IjoxfQ=='
  assert.equal(validateEncryptedPrivateKeysPayload(bundle), bundle)
})

test('field not sent (old client) → undefined, backward compatible', () => {
  assert.equal(validateEncryptedPrivateKeysPayload(undefined), undefined)
  assert.equal(validateEncryptedPrivateKeysPayload(null), undefined)
})

test('empty payload rejected (400)', () => {
  assert.throws(
    () => validateEncryptedPrivateKeysPayload(''),
    (e: unknown) => {
      const err = e as { status?: number; message?: string }
      return err instanceof Error && err.status === 400
    }
  )
})

test('payload over the length limit rejected (400)', () => {
  const tooBig = 'a'.repeat(ENCRYPTED_KEYS_MAX_LENGTH + 1)
  assert.throws(
    () => validateEncryptedPrivateKeysPayload(tooBig),
    (e: unknown) => {
      const err = e as { status?: number }
      return err instanceof Error && err.status === 400
    }
  )
})

test('non-string payload rejected (400)', () => {
  assert.throws(
    () => validateEncryptedPrivateKeysPayload(123),
    (e: unknown) => {
      const err = e as { status?: number }
      return err instanceof Error && err.status === 400
    }
  )
  assert.throws(
    () => validateEncryptedPrivateKeysPayload({}),
    (e: unknown) => {
      const err = e as { status?: number }
      return err instanceof Error && err.status === 400
    }
  )
})

test('the Prisma patch encodes UTF-8 to Buffer bytes (not base64url)', () => {
  const bundle = 'encrypted-bundle-payload'
  const patch = toEncryptedPrivateKeyPatch(bundle)
  assert.deepEqual(patch, {
    encryptedPrivateKey: Buffer.from(bundle, 'utf8')
  })
  assert.equal(patch.encryptedPrivateKey.toString('utf8'), bundle)
})
