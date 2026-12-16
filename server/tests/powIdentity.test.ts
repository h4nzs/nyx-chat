// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { powRateKey, resolvePowIdentity } from '../src/utils/powIdentity.js'
import { pepperedIdentifier } from '../src/utils/atRestSecrets.js'

test('userId priority first (cannot be forged by the client)', () => {
  const id = resolvePowIdentity({
    userId: 'u1',
    instId: 'inst-rotated',
    fingerprint: 'fp',
    ip: '1.2.3.4'
  })
  assert.deepEqual(id, { primaryId: 'u1', prefix: 'pow:user' })
})

test('fallback to instId when userId is empty', () => {
  const id = resolvePowIdentity({
    userId: undefined,
    instId: 'inst-1',
    fingerprint: 'fp',
    ip: '1.2.3.4'
  })
  assert.deepEqual(id, { primaryId: 'inst-1', prefix: 'pow:inst' })
})

test('fallback to fingerprint then ip', () => {
  assert.deepEqual(resolvePowIdentity({ fingerprint: 'fp', ip: '1.2.3.4' }), {
    primaryId: 'fp',
    prefix: 'pow:fp'
  })
  assert.deepEqual(resolvePowIdentity({ ip: '1.2.3.4' }), {
    primaryId: '1.2.3.4',
    prefix: 'pow:ip'
  })
})

test('array-typed header (express req.headers shape) → first valid value', () => {
  assert.deepEqual(resolvePowIdentity({ instId: ['', 'inst-a'] }), {
    primaryId: 'inst-a',
    prefix: 'pow:inst'
  })
  assert.deepEqual(resolvePowIdentity({ fingerprint: ['fp-x'] }), {
    primaryId: 'fp-x',
    prefix: 'pow:fp'
  })
})

test('all identities empty → null (the route throws 400)', () => {
  assert.equal(resolvePowIdentity({}), null)
  assert.equal(resolvePowIdentity({ userId: '', instId: [], fingerprint: [], ip: '' }), null)
})

test('powRateKey: HMAC pepper (low-entropy IPs cannot be enumerated)', () => {
  const ipIdentity = { prefix: 'pow:ip', primaryId: '203.0.113.7' } as const
  const key = powRateKey(ipIdentity)

  assert.equal(key, pepperedIdentifier('pow:ip:203.0.113.7'))
  assert.match(key, /^[a-f0-9]{64}$/)
  assert.ok(!key.includes('203.0.113.7'), 'the client address must not be in the key')
  assert.doesNotMatch(key, /^[a-f0-9]{16}$/, 'not an unkeyed hash truncation')

  assert.equal(powRateKey(ipIdentity), key)
  assert.notEqual(powRateKey({ prefix: 'pow:ip', primaryId: '203.0.113.8' }), key)
  assert.notEqual(powRateKey({ prefix: 'pow:inst', primaryId: '203.0.113.7' }), key)
})

test('/pow/challenge wiring uses powRateKey (not an unkeyed hash)', () => {
  const src = readFileSync(new URL('../src/routes/auth.ts', import.meta.url), 'utf8')
  assert.match(src, /const rateKey = powRateKey\(identity\)/)
  assert.doesNotMatch(src, /stableHash/)
})
