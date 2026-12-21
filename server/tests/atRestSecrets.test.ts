// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import { env } from '../src/config.js'
import {
  AT_REST_ENVELOPE_V2,
  PEPPER_SEAL_KEY_ID,
  atRestStatus,
  clearAtRestSecretCacheForTests,
  credentialTokenMatches,
  getAtRestKeyring,
  getAtRestPepper,
  generateShareId,
  hashCredentialToken,
  identifierLookupCandidates,
  isSearchableIdentifier,
  isShareId,
  openAtRest,
  pepperedIdentifier,
  sealAtRest,
  sealedKeyId
} from '../src/utils/atRestSecrets.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (p: string) => readFileSync(path.join(here, p), 'utf8')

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

test('pepper: identifier is deterministic but changes when the pepper changes', async () => {
  const raw = '203.0.113.7'
  const a = await withPepper('pepper-one', () => pepperedIdentifier(raw))
  const aAgain = await withPepper('pepper-one', () => pepperedIdentifier(raw))
  const b = await withPepper('pepper-two', () => pepperedIdentifier(raw))

  assert.equal(a, aAgain, 'same value + same pepper → same hash (lookup by equality still works)')
  assert.notEqual(a, b, 'different pepper → different hash (a global rainbow table does not work)')
  assert.notEqual(a, raw, 'raw values are never stored')
  assert.match(a, /^[a-f0-9]{64}$/, '64-hex shape')
})

test('pepper: a DB dump without the pepper cannot reverse IPs/fingerprints', async () => {
  // Simulate attacker A1: it holds a hash from the dump but not the pepper.
  const dumped = await withPepper('pepper-production', () => pepperedIdentifier('1.2.3.4'))
  const attackerGuess = await withPepper('tebakan-attacker', () => pepperedIdentifier('1.2.3.4'))
  assert.notEqual(
    dumped,
    attackerGuess,
    'guessing an IP without the pepper does not yield the same hash'
  )
})

test('[docs/45 §45.5 Phase 4 — R5] identifierLookupCandidates: hash shapes only, never raw values', async () => {
  const clientHash = 'A'.repeat(43)
  const candidates = await withPepper('p', () => identifierLookupCandidates(clientHash))
  assert.equal(candidates.length, 1, 'client hash → one candidate (peppered)')
  assert.equal(candidates[0], await withPepper('p', () => pepperedIdentifier(clientHash)))

  // R5: a raw value (username/email) must never be a lookup candidate.
  const rawCandidates = await withPepper('p', () => identifierLookupCandidates('alice@example.com'))
  assert.deepEqual(rawCandidates, [
    await withPepper('p', () => pepperedIdentifier('alice@example.com'))
  ])
  assert.equal(
    rawCandidates.includes('alice@example.com'),
    false,
    'raw values are never sent to the DB'
  )
})

test('identifierLookupCandidates: 64-hex (server echo) is used as-is as the only candidate', async () => {
  const pepperedEcho = await withPepper('p', () => pepperedIdentifier('A'.repeat(43)))
  const candidates = await withPepper('p', () => identifierLookupCandidates(pepperedEcho))
  assert.deepEqual(candidates, [pepperedEcho])
  assert.deepEqual(
    await withPepper('p', () => identifierLookupCandidates(pepperedEcho.toUpperCase())),
    [pepperedEcho],
    'hex dinormalisasi ke lowercase'
  )
})

test('isSearchableIdentifier: 43-char base64url, 64-hex, or shareId `s1_`', async () => {
  assert.equal(isSearchableIdentifier('A'.repeat(43)), true)
  assert.equal(isSearchableIdentifier('a'.repeat(64)), true)
  assert.equal(isSearchableIdentifier(generateShareId()), true)
  assert.equal(isSearchableIdentifier('alice'), false)
  assert.equal(isSearchableIdentifier('alice@example.com'), false)
  assert.equal(isSearchableIdentifier('A'.repeat(42)), false)
  assert.equal(isSearchableIdentifier('z'.repeat(64)), false)
  assert.equal(
    isSearchableIdentifier('s1_' + 'A'.repeat(42)),
    false,
    'shareId must be 43 chars after the prefix'
  )
})

test('[docs/28 §R5] generateShareId: random, prefixed, and does not use the pepper', async () => {
  const ids = Array.from({ length: 50 }, () => generateShareId())
  assert.equal(new Set(ids).size, ids.length, 'every shareId is unique')
  for (const id of ids) {
    assert.match(id, /^s1_[A-Za-z0-9_-]{43}$/)
    assert.equal(isShareId(id), true)
  }
  assert.equal(isShareId('A'.repeat(43)), false, 'an old hash is not a shareId')
  assert.equal(isShareId('s1_' + 'A'.repeat(44)), false)
  assert.equal(isShareId(undefined), false)

  const id = generateShareId()
  const a = await withPepper('p-one', () => isShareId(id))
  const b = await withPepper('p-two', () => isShareId(id))
  assert.equal(a, b)
})

test('hashCredentialToken: SHA-256 hex (pola adminSecretHash)', () => {
  const token = 'a'.repeat(64)
  const expected = createHash('sha256').update(token).digest('hex')
  assert.equal(hashCredentialToken(token), expected)
  assert.match(hashCredentialToken('short'), /^[a-f0-9]{64}$/)
})

test('credentialTokenMatches: only the stored hashed value is accepted', () => {
  const token = 'b'.repeat(64)
  const storedHashed = hashCredentialToken(token)

  assert.equal(
    credentialTokenMatches(storedHashed, token),
    true,
    'correct token against the stored (hashed) value'
  )
  assert.equal(
    credentialTokenMatches(token, token),
    false,
    'plaintext (pre-hash) NO LONGER authorizes'
  )
  assert.equal(credentialTokenMatches(storedHashed, 'c'.repeat(64)), false, 'wrong token rejected')
  assert.equal(credentialTokenMatches(null, token), false, 'no stored secret → no access')
  assert.equal(credentialTokenMatches(storedHashed, ''), false, 'empty presentation rejected')
})

test('sealAtRest: ENC2 deterministic, AAD binds the key id, old format rejected', async () => {
  const value = 'sample-api-key-secret'

  await withPepper('p-seal', async () => {
    const sealedA = await sealAtRest(value)
    const sealedB = await sealAtRest(value)
    assert.equal(
      sealedA,
      sealedB,
      'same plaintext → same sealed (the column can still be looked up)'
    )
    assert.match(
      sealedA,
      new RegExp(`^${AT_REST_ENVELOPE_V2}:${PEPPER_SEAL_KEY_ID}:`),
      'always prefixed with the key id'
    )
    assert.equal(sealedKeyId(sealedA), PEPPER_SEAL_KEY_ID)

    const other = await sealAtRest(`${value}-lain`)
    assert.notEqual(sealedA, other, 'plaintext beda → sealed beda')

    assert.equal(await openAtRest(sealedA), value, 'roundtrip with the same pepper')

    const tampered = `${sealedA.slice(0, -1)}${sealedA.slice(-1) === 'A' ? 'B' : 'A'}`
    assert.equal(await openAtRest(tampered), null, 'tampered ciphertext → null')

    const bare = Buffer.from('old-row-without-prefix').toString('base64url')
    assert.equal(sealedKeyId(bare), null, 'no ENC2 prefix = not an envelope')
    assert.equal(await openAtRest(bare), null, 'old rows are not read silently')
    assert.equal(await openAtRest('plaintext-legacy'), null, 'plaintext is not sealed')
    assert.equal(await openAtRest(null), null)
  })

  const sealedProduksi = await withPepper('p-seal', () => sealAtRest(value))
  await withPepper('pepper-attacker', async () => {
    assert.equal(
      await openAtRest(sealedProduksi),
      null,
      'without the right pepper, sealed is not readable'
    )
  })
})

async function withKeyring<T>(keyring: string | undefined, fn: () => T | Promise<T>): Promise<T> {
  const prevKeyring = process.env.NYX_AT_REST_KEYRING
  const prevFile = process.env.NYX_AT_REST_KEYRING_FILE
  delete process.env.NYX_AT_REST_KEYRING_FILE
  if (keyring === undefined) delete process.env.NYX_AT_REST_KEYRING
  else process.env.NYX_AT_REST_KEYRING = keyring
  clearAtRestSecretCacheForTests()
  try {
    return await fn()
  } finally {
    if (prevKeyring === undefined) delete process.env.NYX_AT_REST_KEYRING
    else process.env.NYX_AT_REST_KEYRING = prevKeyring
    if (prevFile === undefined) delete process.env.NYX_AT_REST_KEYRING_FILE
    else process.env.NYX_AT_REST_KEYRING_FILE = prevFile
    clearAtRestSecretCacheForTests()
  }
}

const KEYRING_2026_11 = JSON.stringify({
  active: 'k2026-11',
  keys: {
    'k2026-11': 'key-material-rotation-november-2026',
    'k2026-10': 'key-material-rotation-october-2026'
  }
})

test('no key ring: p1 key, always ENC2', async () => {
  await withPepper('p-pepper', () =>
    withKeyring(undefined, async () => {
      const sealed = await sealAtRest('value-without-keyring')
      assert.match(sealed, new RegExp(`^${AT_REST_ENVELOPE_V2}:${PEPPER_SEAL_KEY_ID}:`))
      assert.equal(sealedKeyId(sealed), PEPPER_SEAL_KEY_ID)
      assert.equal(await openAtRest(sealed), 'value-without-keyring')

      const status = atRestStatus()
      assert.equal(status.activeKeyId, PEPPER_SEAL_KEY_ID)
      assert.equal(status.keyCount, 1)
      assert.match(status.envelope, /^ENC2:/)
      assert.equal('legacyReadable' in status, false, 'no legacy read status')
      assert.equal(status.custody.provider, 'none')
    })
  )
})

test('active key ring: ENC2 writes with the active id, roundtrip, status without material', async () => {
  await withPepper('p-rotation', () =>
    withKeyring(KEYRING_2026_11, async () => {
      const sealedA = await sealAtRest('sample-api-key')
      const sealedB = await sealAtRest('sample-api-key')

      assert.match(
        sealedA,
        new RegExp(`^${AT_REST_ENVELOPE_V2}:k2026-11:`),
        'prefix includes the active key id'
      )
      assert.equal(sealedA, sealedB, 'deterministic per key → the column can still be looked up')
      assert.equal(sealedKeyId(sealedA), 'k2026-11')
      assert.equal(await openAtRest(sealedA), 'sample-api-key')
      assert.notEqual(await sealAtRest('sample-api-key-lain'), sealedA)

      const status = atRestStatus()
      assert.equal(status.activeKeyId, 'k2026-11')
      assert.equal(status.keyCount, 3, 'two operator keys + p1 key')
      assert.equal(status.custody.provider, 'env')
      assert.equal('legacyReadable' in status, false)
      assert.doesNotMatch(
        JSON.stringify(status),
        /key-material/,
        'status must not include key material'
      )
    })
  )
})

test('AAD: moving the key id on the envelope makes decryption fail', async () => {
  await withPepper('p-aad', () =>
    withKeyring(KEYRING_2026_11, async () => {
      const sealed = await sealAtRest('user-abc')
      const moved = sealed.replace(':k2026-11:', ':k2026-10:')
      assert.equal(sealedKeyId(moved), 'k2026-10', 'id is still valid and its key exists')
      assert.equal(await openAtRest(moved), null, 'AAD binds the ciphertext to its original key id')
    })
  )
})

test('key ring rotation: old-key rows still open, lookup uses the active key', async () => {
  const KEYRING_2026_10 = JSON.stringify({
    active: 'k2026-10',
    keys: {
      'k2026-11': 'key-material-rotation-november-2026',
      'k2026-10': 'key-material-rotation-october-2026'
    }
  })
  const oldSealed = await withPepper('p-rotate', () =>
    withKeyring(KEYRING_2026_10, () => sealAtRest('user-abc'))
  )

  await withPepper('p-rotate', () =>
    withKeyring(KEYRING_2026_11, async () => {
      assert.equal(
        await openAtRest(oldSealed),
        'user-abc',
        'old key still in the ring → row readable'
      )
      const activeSealed = await sealAtRest('user-abc')
      assert.equal(sealedKeyId(activeSealed), 'k2026-11')
      assert.notEqual(activeSealed, oldSealed, 'new writes always use the active key')
    })
  )
})

test('fail-closed: unknown key id / broken key ring', async () => {
  await withPepper('p-fail', () =>
    withKeyring(KEYRING_2026_11, async () => {
      const orphan = `${AT_REST_ENVELOPE_V2}:k-missing:${Buffer.from('x'.repeat(40)).toString('base64url')}`
      assert.equal(sealedKeyId(orphan), 'k-missing')
      assert.equal(await openAtRest(orphan), null, 'unknown key id = visible read failure')
      assert.equal(await openAtRest(`${AT_REST_ENVELOPE_V2}:k2026-11:!!not-base64!!`), null)
    })
  )

  const broken = [
    'not-json',
    JSON.stringify({ active: 'k1' }),
    JSON.stringify({ active: 'k1', keys: {} }),
    JSON.stringify({ active: 'k2', keys: { k1: 'key-material-that-is-long-enough' } }),
    JSON.stringify({
      active: PEPPER_SEAL_KEY_ID,
      keys: { k1: 'key-material-that-is-long-enough' }
    }),
    JSON.stringify({
      active: 'k1',
      keys: { [PEPPER_SEAL_KEY_ID]: 'key-material-that-is-long-enough' }
    }),
    JSON.stringify({ active: 'k1', keys: { k1: 'short' } })
  ]
  for (const keyring of broken) {
    await withPepper('p-fail', () =>
      withKeyring(keyring, async () => {
        assert.throws(() => getAtRestKeyring(), /NYX_AT_REST_KEYRING/, `must reject: ${keyring}`)
      })
    )
  }
})

test('key ring from a custody file (NYX_AT_REST_KEYRING_FILE)', async () => {
  const file = path.join(here, 'tmp-keyring-at-rest.json')
  writeFileSync(file, KEYRING_2026_11, { mode: 0o600 })
  try {
    await withPepper('p-file', async () => {
      const prev = process.env.NYX_AT_REST_KEYRING
      delete process.env.NYX_AT_REST_KEYRING
      process.env.NYX_AT_REST_KEYRING_FILE = file
      clearAtRestSecretCacheForTests()
      try {
        const sealed = await sealAtRest('value-from-file')
        assert.match(sealed, /^ENC2:k2026-11:/)
        assert.equal(await openAtRest(sealed), 'value-from-file')
        assert.equal(atRestStatus().custody.provider, 'file')
        assert.equal(atRestStatus().custody.source, file)
      } finally {
        if (prev === undefined) delete process.env.NYX_AT_REST_KEYRING
        else process.env.NYX_AT_REST_KEYRING = prev
        delete process.env.NYX_AT_REST_KEYRING_FILE
        clearAtRestSecretCacheForTests()
      }
    })
  } finally {
    unlinkSync(file)
  }
})

test('contract: one ENC2 format, no legacy reader, production pepper required from env', () => {
  const src = read('../src/utils/atRestSecrets.ts')
  assert.match(src, /NYX_AT_REST_PEPPER/, 'pepper env name locked')
  assert.match(
    src,
    /env\.nodeEnv === 'production'[\s\S]*throw new Error/,
    'production without pepper = fail-closed'
  )
  assert.doesNotMatch(
    src,
    /prisma/i,
    'this helper must NOT touch the DB (otherwise the pepper leaks through dumps)'
  )
  assert.doesNotMatch(src, /LEGACY_SEAL_KEY_ID|sealedLookupCandidates/, 'no legacy key/format path')
  assert.match(src, /envelopeAad/, 'AAD binds the key id')

  const prev = process.env.NYX_AT_REST_PEPPER
  delete process.env.NYX_AT_REST_PEPPER
  clearAtRestSecretCacheForTests()
  try {
    if (env.nodeEnv === 'production') {
      assert.throws(
        () => getAtRestPepper(),
        /NYX_AT_REST_PEPPER/,
        'production without pepper = fail-closed (not a dev-derived pepper)'
      )
    } else {
      assert.equal(
        typeof getAtRestPepper(),
        'string',
        'non-production: dev fallback so onboarding does not break'
      )
    }
  } finally {
    if (prev !== undefined) process.env.NYX_AT_REST_PEPPER = prev
    clearAtRestSecretCacheForTests()
  }
})
