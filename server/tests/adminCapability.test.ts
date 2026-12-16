// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  extractHeader,
  hashAdminToken,
  isAdminTokenValid,
  requireAdminCapability,
  type AdminCapabilityDb,
} from '../src/utils/adminCapability.js'
import { safeEqualStrings } from '../src/utils/validate.js'

test('hashAdminToken → SHA-256 lowercase hex 64-char (adminSecretHash column contract)', () => {
  const token = 'AbC123_-token/base64url+dib64url'
  const h = hashAdminToken(token)
  assert.match(h, /^[a-f0-9]{64}$/)
  const expected = createHash('sha256').update(token, 'utf8').digest('hex')
  assert.equal(h, expected)
})

test('hashAdminToken is deterministic & input-sensitive', () => {
  assert.equal(hashAdminToken('same'), hashAdminToken('same'))
  assert.notEqual(hashAdminToken('token-a'), hashAdminToken('token-b'))
  assert.notEqual(hashAdminToken('Token'), hashAdminToken('token'))
})

test('hashAdminToken two different tokens never collide in practice (256-bit sanity)', () => {
  const seen = new Set<string>()
  for (let i = 0; i < 1000; i++) {
    const h = hashAdminToken(`tok-${i}`)
    assert.ok(!seen.has(h), `collision at i=${i}`)
    seen.add(h)
  }
})

test('extractHeader: a string is passed through unchanged', () => {
  assert.equal(extractHeader('tok'), 'tok')
  assert.equal(extractHeader(''), '')
})

test('extractHeader: array header takes the first element (req.headers returns an array for duplicate headers)', () => {
  assert.equal(extractHeader(['tok-a', 'tok-b']), 'tok-a')
  assert.equal(extractHeader([]), '')
})

test('extractHeader: non-string/undefined → empty string', () => {
  assert.equal(extractHeader(undefined), '')
  assert.equal(extractHeader(null), '')
  assert.equal(extractHeader(123), '')
  assert.equal(extractHeader({ evil: true }), '')
})

test('valid token → true (hash matches)', () => {
  const token = 'valid-admin-capability-token'
  assert.equal(isAdminTokenValid(hashAdminToken(token), token), true)
})

test('wrong token → false', () => {
  const token = 'valid-admin-capability-token'
  assert.equal(isAdminTokenValid(hashAdminToken(token), 'wrong-token'), false)
})

test('empty/missing token → false when a hash is set (fail closed)', () => {
  const hash = hashAdminToken('some-token')
  assert.equal(isAdminTokenValid(hash, ''), false)
  assert.equal(isAdminTokenValid(hash, undefined as unknown as string), false)
})

test('NULL/undefined hash → fail-closed (no group bypass without a capability)', () => {
  assert.equal(isAdminTokenValid(null, ''), false)
  assert.equal(isAdminTokenValid(null, 'whatever'), false)
  assert.equal(isAdminTokenValid(undefined, ''), false)
})

test('timing-safe comparison is done on the HASH — token length does not leak', () => {
  const token = 'short'
  const hash = hashAdminToken(token)
  assert.equal(isAdminTokenValid(hash, 'x'.repeat(4096)), false)
  assert.equal(isAdminTokenValid(hash, 'x'), false)
  assert.equal(safeEqualStrings(hash, hash), true)
})

test('hash presented as a token (wrong direction) → false', () => {
  const token = 'real-token'
  assert.equal(isAdminTokenValid(hashAdminToken(token), hashAdminToken(token)), false)
})

function fakeDb(hash: string | null): AdminCapabilityDb {
  return {
    conversation: {
      findUnique: async () => ({ groupState: { adminSecretHash: hash } }),
    },
  };
}

test('requireAdminCapability: conversation missing → 404', async () => {
  const missing: AdminCapabilityDb = {
    conversation: { findUnique: async () => null },
  };
  assert.deepEqual(await requireAdminCapability(missing, 'missing', {}), {
    ok: false,
    status: 404,
    error: 'Not found',
  });
});

test('requireAdminCapability: wrong/missing token → 403', async () => {
  const db = fakeDb(hashAdminToken('admin-token'));
  assert.deepEqual(await requireAdminCapability(db, 'conv', {}), {
    ok: false,
    status: 403,
    error: 'ADMIN_AUTH_REQUIRED: Invalid or missing X-Admin-Token',
  });
  assert.deepEqual(
    await requireAdminCapability(db, 'conv', { 'x-admin-token': 'wrong' }),
    {
      ok: false,
      status: 403,
      error: 'ADMIN_AUTH_REQUIRED: Invalid or missing X-Admin-Token',
    }
  );
});

test('requireAdminCapability: valid token → ok', async () => {
  const db = fakeDb(hashAdminToken('admin-token'));
  assert.deepEqual(
    await requireAdminCapability(db, 'conv', { 'x-admin-token': 'admin-token' }),
    { ok: true }
  );
});
