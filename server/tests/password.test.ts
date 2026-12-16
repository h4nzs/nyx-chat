// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hashPassword, verifyPassword } from '../src/utils/password.js'

test('hash + verify round-trip succeeds', async () => {
  const hash = await hashPassword('CorrectHorseBatteryStaple123!')
  assert.equal(typeof hash, 'string')
  assert.equal(await verifyPassword('CorrectHorseBatteryStaple123!', hash), true)
})

test('wrong password rejected', async () => {
  const hash = await hashPassword('RightPass123!')
  assert.equal(await verifyPassword('WrongPass123!', hash), false)
})

test('unique salt — the same password does not hash identically', async () => {
  const h1 = await hashPassword('SamePassword123')
  const h2 = await hashPassword('SamePassword123')
  assert.notEqual(h1, h2)
})

test('verifying a corrupt hash does not throw', async () => {
  assert.equal(await verifyPassword('whatever', 'not-argon2-hash'), false)
})
