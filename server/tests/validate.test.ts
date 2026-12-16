// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { safeEqualStrings } from '../src/utils/validate.js'

test('same string → true', () => {
  assert.equal(safeEqualStrings('secret-token-abc', 'secret-token-abc'), true)
})

test('different string (same length) → false', () => {
  assert.equal(safeEqualStrings('secret-token-abc', 'secret-token-abd'), false)
})

test('different lengths → false (length does not leak via comparison)', () => {
  assert.equal(safeEqualStrings('short', 'much-longer-token-value'), false)
})

test('null/undefined/non-string → false', () => {
  assert.equal(safeEqualStrings(null, 'x'), false)
  assert.equal(safeEqualStrings('x', undefined), false)
  assert.equal(safeEqualStrings(undefined, undefined), false)
})

test('same empty string → true (edge)', () => {
  assert.equal(safeEqualStrings('', ''), true)
})
