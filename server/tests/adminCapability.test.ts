// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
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

test('hashAdminToken → SHA-256 hex lowercase 64-char (kontrak kolom adminSecretHash)', () => {
  const token = 'AbC123_-token/base64url+dib64url'
  const h = hashAdminToken(token)
  assert.match(h, /^[a-f0-9]{64}$/)
  const expected = createHash('sha256').update(token, 'utf8').digest('hex')
  assert.equal(h, expected)
})

test('hashAdminToken deterministik & sensitif input', () => {
  assert.equal(hashAdminToken('sama'), hashAdminToken('sama'))
  assert.notEqual(hashAdminToken('token-a'), hashAdminToken('token-b'))
  assert.notEqual(hashAdminToken('Token'), hashAdminToken('token'))
})

test('hashAdminToken dua token berbeda TIDAK pernah tabrakan praktis (sanity 256-bit)', () => {
  const seen = new Set<string>()
  for (let i = 0; i < 1000; i++) {
    const h = hashAdminToken(`tok-${i}`)
    assert.ok(!seen.has(h), `collision at i=${i}`)
    seen.add(h)
  }
})

test('extractHeader: string diteruskan apa adanya', () => {
  assert.equal(extractHeader('tok'), 'tok')
  assert.equal(extractHeader(''), '')
})

test('extractHeader: array header diambil elemen pertama (req.headers kembalikan array untuk header duplikat)', () => {
  assert.equal(extractHeader(['tok-a', 'tok-b']), 'tok-a')
  assert.equal(extractHeader([]), '')
})

test('extractHeader: non-string/undefined → string kosong', () => {
  assert.equal(extractHeader(undefined), '')
  assert.equal(extractHeader(null), '')
  assert.equal(extractHeader(123), '')
  assert.equal(extractHeader({ evil: true }), '')
})

test('token valid → true (hash cocok)', () => {
  const token = 'valid-admin-capability-token'
  assert.equal(isAdminTokenValid(hashAdminToken(token), token), true)
})

test('token salah → false', () => {
  const token = 'valid-admin-capability-token'
  assert.equal(isAdminTokenValid(hashAdminToken(token), 'wrong-token'), false)
})

test('token kosong/missing → false saat hash terpasang (fail closed)', () => {
  const hash = hashAdminToken('some-token')
  assert.equal(isAdminTokenValid(hash, ''), false)
  assert.equal(isAdminTokenValid(hash, undefined as unknown as string), false)
})

test('hash NULL/undefined → fail-closed (tidak ada bypass grup tanpa capability)', () => {
  assert.equal(isAdminTokenValid(null, ''), false)
  assert.equal(isAdminTokenValid(null, 'whatever'), false)
  assert.equal(isAdminTokenValid(undefined, ''), false)
})

test('perbandingan timing-safe dilakukan pada HASH — panjang token tidak bocor', () => {
  const token = 'short'
  const hash = hashAdminToken(token)
  assert.equal(isAdminTokenValid(hash, 'x'.repeat(4096)), false)
  assert.equal(isAdminTokenValid(hash, 'x'), false)
  assert.equal(safeEqualStrings(hash, hash), true)
})

test('hash dipresentasikan sebagai token (salah arah) → false', () => {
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

test('requireAdminCapability: conversation hilang → 404', async () => {
  const missing: AdminCapabilityDb = {
    conversation: { findUnique: async () => null },
  };
  assert.deepEqual(await requireAdminCapability(missing, 'missing', {}), {
    ok: false,
    status: 404,
    error: 'Not found',
  });
});

test('requireAdminCapability: token salah/hilang → 403', async () => {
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

test('requireAdminCapability: token valid → ok', async () => {
  const db = fakeDb(hashAdminToken('admin-token'));
  assert.deepEqual(
    await requireAdminCapability(db, 'conv', { 'x-admin-token': 'admin-token' }),
    { ok: true }
  );
});
