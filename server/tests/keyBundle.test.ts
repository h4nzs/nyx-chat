// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'buffer'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import {
  parseCachedDeviceTemplates,
  parseOtpkMode,
  requireBundleDevice,
  toBase64Url,
  toDeviceTemplate,
  toOneTimePreKey,
  toOptionalBase64Url,
  toPreKeyBundle,
  toPublicDeviceBundle
} from '../src/utils/keyBundle.js'

const B = (s: string) => Buffer.from(s, 'utf8')

test('toBase64Url accepts Buffer, Uint8Array, and string', () => {
  const expected = B('hello').toString('base64url')
  assert.equal(toBase64Url(B('hello')), expected)
  assert.equal(toBase64Url(new Uint8Array(B('hello'))), expected)
  assert.equal(toBase64Url('abc-_'), 'abc-_')
})

test('toOptionalBase64Url: null/undefined → null, value → base64url', () => {
  assert.equal(toOptionalBase64Url(null), null)
  assert.equal(toOptionalBase64Url(undefined), null)
  assert.equal(toOptionalBase64Url(B('x')), B('x').toString('base64url'))
})

test('toDeviceTemplate maps the PQ identity + PQ signed pre-key', () => {
  const template = toDeviceTemplate({
    id: 'dev-1',
    pqPublicKey: B('pqpk'),
    signingKeyV2: B('skv2'),
    preKeyBundle: {
      pqKey: B('pqspk'),
      signatureV2: B('sig')
    }
  })

  assert.deepEqual(template, {
    id: 'dev-1',
    pqIdentityKey: B('pqpk').toString('base64url'),
    signingKeyV2: B('skv2').toString('base64url'),
    signedPreKey: { pqKey: B('pqspk').toString('base64url') }
  })
})

test('toDeviceTemplate: preKeyBundle null → signedPreKey null', () => {
  const template = toDeviceTemplate({
    id: 'dev-2',
    pqPublicKey: 'pq-b64',
    signingKeyV2: 'skv2-b64',
    preKeyBundle: null
  })

  assert.equal(template.signedPreKey, null)
  assert.equal(template.pqIdentityKey, 'pq-b64')
  assert.equal(template.signingKeyV2, 'skv2-b64')
})

const TEMPLATE = {
  id: 'dev-9',
  pqIdentityKey: 'pqidk',
  signingKeyV2: 'skv2',
  signedPreKey: { pqKey: 'pqspk' }
}

test('toOneTimePreKey: binary → base64url, string as-is', () => {
  const mapped = toOneTimePreKey({
    id: 'otpk-1',
    keyId: 7,
    pqPublicKey: new Uint8Array(B('otpk-pq'))
  })
  assert.deepEqual(mapped, {
    keyId: 7,
    pqKey: B('otpk-pq').toString('base64url')
  })

  assert.equal(toOneTimePreKey({ id: 'x', keyId: 1, pqPublicKey: 'abc-_' }).pqKey, 'abc-_')
  assert.equal(toOneTimePreKey({ id: 'x', keyId: 1, pqPublicKey: Buffer.alloc(0) }).pqKey, '')
})

test('toPreKeyBundle: OTPK included when present, field gone when exhausted', () => {
  const withOtpk = toPreKeyBundle(TEMPLATE, {
    id: 'otpk-1',
    keyId: 3,
    pqPublicKey: B('otpk')
  })
  assert.deepEqual(withOtpk.oneTimePreKey, { keyId: 3, pqKey: B('otpk').toString('base64url') })
  assert.equal(withOtpk.deviceId, 'dev-9')
  assert.equal(withOtpk.signedPreKey?.pqKey, 'pqspk')

  for (const empty of [null, undefined]) {
    const bundle = toPreKeyBundle(TEMPLATE, empty)
    assert.ok(!('oneTimePreKey' in bundle), 'the field must not appear when OTPK is exhausted')
    assert.equal(bundle.pqIdentityKey, 'pqidk')
  }
})

test('requireBundleDevice: picks the first, the two 404 conditions are distinguished', () => {
  const device = { id: 'dev-1', pqPublicKey: B('pqpk'), signingKeyV2: B('skv2') }
  assert.equal(requireBundleDevice([device]), device)

  assert.throws(
    () => requireBundleDevice([]),
    (error: unknown) => {
      const apiError = error as { status?: number; message?: string }
      return (
        apiError.status === 404 && apiError.message === 'User does not have any active devices.'
      )
    }
  )
  assert.throws(
    () => requireBundleDevice([{ id: 'dev-2', pqPublicKey: null, signingKeyV2: B('skv2') }]),
    (error: unknown) => {
      const apiError = error as { status?: number; message?: string }
      return (
        apiError.status === 404 && apiError.message === 'Device identity not fully initialized.'
      )
    }
  )
  assert.throws(
    () => requireBundleDevice([{ id: 'dev-3', pqPublicKey: B('pqpk'), signingKeyV2: null }]),
    (error: unknown) => (error as { status?: number }).status === 404
  )
})

// consumeOtpkQuota must run before claimOneTimePreKey on both paths, or a
// rejected request still burns a one-time key.
test('wiring keys.ts: quota is checked before an OTPK is claimed (fail-closed)', () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const source = readFileSync(path.join(here, '../src/routes/keys.ts'), 'utf8')

  const consumeCall = 'claimOneTimePreKey('
  assert.ok(source.includes(consumeCall), 'both paths claim through the shared paged util')

  const quotaCalls = source.split('consumeOtpkQuota(').length - 1
  assert.ok(quotaCalls >= 2, `both paths must check the quota, found ${quotaCalls}`)

  const firstQuota = source.indexOf('consumeOtpkQuota(')
  const firstConsume = source.indexOf(consumeCall)
  assert.ok(
    firstQuota > -1 && firstConsume > -1 && firstQuota < firstConsume,
    'quota comes before the claim'
  )

  assert.match(source, /consumeOtpkQuota\(\(req\.user as AuthJwtPayload\)\.id, userIds\)/)

  const utilCalls = source.split('toPreKeyBundle(').length - 1
  assert.ok(utilCalls >= 2, `both paths must use toPreKeyBundle, found ${utilCalls}`)
  assert.ok(
    !source.includes('bundle.oneTimePreKey ='),
    'inline OTPK mapping must stay out of the route'
  )
  assert.ok(
    !source.includes('Buffer.isBuffer(otpk.publicKey)'),
    'inline binary handling must stay out of the route'
  )

  const page = readFileSync(path.join(here, '../src/utils/preKeyPage.ts'), 'utf8')
  assert.match(page, /UPDATE "PreKeyPage"/, 'the claim is one UPDATE over a page')
  assert.match(page, /FOR UPDATE/, 'a concurrent claim waits for the page row lock')
  const claimSql = page.slice(page.indexOf('UPDATE "PreKeyPage"'), page.indexOf('RETURNING "id"'))
  assert.doesNotMatch(
    claimSql,
    /SKIP LOCKED/,
    'skipping the page would report an empty pool while it still holds keys'
  )
})

test('wiring preKeyPage.ts: the claim is one atomic UPDATE over a page', () => {
  const source = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/utils/preKeyPage.ts'),
    'utf8'
  )
  assert.equal(source.split('UPDATE "PreKeyPage"').length - 1, 1)
  assert.match(source, /RETURNING "id", "startKeyId", "endKeyId", "nextIndex", "pqPublicKeys"/)
  assert.ok(!source.includes('"OneTimePreKey"'), 'the per-key table is gone')
})

test('[docs/45 §45.5 Phase 4] parseOtpkMode: default consume, only `read` skips consumption', () => {
  assert.equal(parseOtpkMode(undefined), 'consume', 'old clients are unchanged')
  assert.equal(parseOtpkMode('consume'), 'consume')
  assert.equal(parseOtpkMode('read'), 'read')
  assert.equal(parseOtpkMode('READ'), 'consume', 'unknown value = safe behaviour (consume)')
  assert.equal(parseOtpkMode(['read']), 'consume', 'query arrays do not pass')
  assert.equal(parseOtpkMode(1), 'consume')
})

test('[docs/45 §45.7 Fase 4] wiring keys.ts: read mode returns WITHOUT consuming an OTPK', () => {
  const source = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/routes/keys.ts'),
    'utf8'
  )
  const guard = source.indexOf("if (otpkMode === 'read')")
  const removal = source.indexOf('claimOneTimePreKey(deviceTemplate.id)')
  assert.ok(guard > 0, 'the read branch is explicit')
  assert.ok(removal > guard, 'the read branch comes BEFORE any claim')
  assert.match(source, /toPreKeyBundle\(deviceTemplate, null\)/, 'read mode sends no oneTimePreKey')
})

test('parseCachedDeviceTemplates: only a non-empty array of device templates is valid', () => {
  assert.deepEqual(parseCachedDeviceTemplates(JSON.stringify([TEMPLATE])), [TEMPLATE])
  assert.equal(
    parseCachedDeviceTemplates(JSON.stringify(TEMPLATE)),
    null,
    'single object is old shape'
  )
  assert.equal(parseCachedDeviceTemplates('[]'), null)
  assert.equal(parseCachedDeviceTemplates('not-json'), null)
  assert.equal(parseCachedDeviceTemplates(JSON.stringify([{ id: 1 }])), null)
})

test('wiring keys.ts: pre-key bundle cache stores every device template as an array', () => {
  const source = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/routes/keys.ts'),
    'utf8'
  )
  assert.match(source, /parseCachedDeviceTemplates\(cached\)/, 'cache reads parse the array')
  assert.match(source, /JSON\.stringify\(templates\)/, 'cache writes store the whole array')
  assert.doesNotMatch(source, /JSON\.stringify\(template\)/, 'no single-device cache writes')
  assert.match(source, /deviceTemplate = templates\[0\]!/, 'single route uses the newest device')
})

test('toPublicDeviceBundle uses deviceId and no signed pre-key', () => {
  const bundle = toPublicDeviceBundle({
    id: 'dev-3',
    pqPublicKey: B('pqpk'),
    signingKeyV2: B('skv2')
  })

  assert.deepEqual(bundle, {
    deviceId: 'dev-3',
    pqIdentityKey: B('pqpk').toString('base64url'),
    signingKeyV2: B('skv2').toString('base64url')
  })
  assert.ok(!('signedPreKey' in bundle))
  assert.ok(!('id' in bundle))
})
