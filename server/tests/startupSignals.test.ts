// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test'
import assert from 'node:assert/strict'

import { abuseGuardStates, startupWarnings } from '../src/utils/startupSignals.js'

test('abuseGuardStates: registration defaults on, explicit off/unknown → 0', () => {
  const on = abuseGuardStates({ ABUSE_REGISTRATION_GUARD: 'on', ABUSE_REQUIRE_ATTESTATION: 'on' })
  assert.deepEqual(on, [
    { guard: 'registration', enabled: 1, mode: 'on' },
    { guard: 'attestation', enabled: 1, mode: 'on' }
  ])

  const defaults = abuseGuardStates({})
  assert.deepEqual(defaults, [
    { guard: 'registration', enabled: 1, mode: 'on' },
    { guard: 'attestation', enabled: 0, mode: 'off' }
  ])

  const off = abuseGuardStates({ ABUSE_REGISTRATION_GUARD: 'off' })
  assert.equal(off[0]?.enabled, 0)

  const bogus = abuseGuardStates({ ABUSE_REGISTRATION_GUARD: 'YES-REALLY' })
  assert.equal(bogus[0]?.enabled, 0)
})

test('abuseGuardStates: shadow mode counts 0 (measures, but does NOT hold)', () => {
  const states = abuseGuardStates({ ABUSE_REGISTRATION_GUARD: 'shadow' })
  assert.deepEqual(states[0], { guard: 'registration', enabled: 0, mode: 'shadow' })
})

test('abuseGuardStates: padded/uppercase env values are normalized', () => {
  const states = abuseGuardStates({
    ABUSE_REGISTRATION_GUARD: ' ON ',
    ABUSE_REQUIRE_ATTESTATION: 'ON'
  })
  assert.equal(states[0]?.enabled, 1)
  assert.equal(states[1]?.enabled, 1)
})

test('startupWarnings: in production, explicit guard off & attestation off warn', () => {
  const warnings = startupWarnings({
    NODE_ENV: 'production',
    ABUSE_REGISTRATION_GUARD: 'off',
    CHAT_SECRET: 'x'
  })
  assert.equal(
    warnings.some((w) => w.includes('ABUSE_REGISTRATION_GUARD is not on in production')),
    true
  )
  assert.equal(
    warnings.some((w) => w.includes('ABUSE_REQUIRE_ATTESTATION is not on in production')),
    true
  )
})

test('startupWarnings: shadow is warned as holding no one', () => {
  const warnings = startupWarnings({
    NODE_ENV: 'production',
    ABUSE_REGISTRATION_GUARD: 'shadow',
    ABUSE_REQUIRE_ATTESTATION: 'on',
    CHAT_SECRET: 'x'
  })
  assert.equal(
    warnings.some((w) => w.includes('the guard only MEASURES')),
    true
  )
  assert.equal(
    warnings.some((w) => w.includes('ABUSE_REQUIRE_ATTESTATION is not on')),
    false
  )
})

test('startupWarnings: unknown env values are reported as defective env', () => {
  const warnings = startupWarnings({ ABUSE_REGISTRATION_GUARD: 'enabled' })
  assert.equal(
    warnings.some((w) => w.includes('is not a known value')),
    true
  )
})

test('startupWarnings: in dev not noisy about guards, but still about the cleanup secret', () => {
  const warnings = startupWarnings({ NODE_ENV: 'development' })
  assert.equal(
    warnings.some((w) => w.includes('not on in production')),
    false
  )
  assert.equal(
    warnings.some((w) => w.includes('ALWAYS reject')),
    true
  )
})

test('startupWarnings: complete configuration → no warnings', () => {
  const warnings = startupWarnings({
    NODE_ENV: 'production',
    ABUSE_REGISTRATION_GUARD: 'on',
    ABUSE_REQUIRE_ATTESTATION: 'on',
    ABUSE_ATTESTATION_ALLOW_UNVERIFIED_CHAIN: 'off',
    ABUSE_ATTESTATION_ROOTS_FILE: '/etc/nyx/attestation-roots.pem',
    ADMIN_CLEANUP_SECRET: 'dedicated',
    ADMIN_CLEANUP_IP_ALLOWLIST: '10.0.0.1',
    CHAT_SECRET: 'shared'
  })
  assert.deepEqual(warnings, [])
})

test('startupWarnings: strict attestation without a pinned root is warned (real devices will be rejected)', () => {
  const warnings = startupWarnings({
    NODE_ENV: 'production',
    ABUSE_REGISTRATION_GUARD: 'on',
    ABUSE_REQUIRE_ATTESTATION: 'on',
    ABUSE_ATTESTATION_ALLOW_UNVERIFIED_CHAIN: 'off',
    ADMIN_CLEANUP_SECRET: 'dedicated',
    ADMIN_CLEANUP_IP_ALLOWLIST: '10.0.0.1',
    CHAT_SECRET: 'shared'
  })
  assert.equal(
    warnings.some((w) => w.includes('no root is pinned yet')),
    true
  )

  const fpOnly = startupWarnings({
    NODE_ENV: 'production',
    ABUSE_REGISTRATION_GUARD: 'on',
    ABUSE_REQUIRE_ATTESTATION: 'on',
    ABUSE_ATTESTATION_ALLOW_UNVERIFIED_CHAIN: 'off',
    ABUSE_ATTESTATION_ROOTS: 'AA:BB:CC:DD',
    ADMIN_CLEANUP_SECRET: 'dedicated',
    ADMIN_CLEANUP_IP_ALLOWLIST: '10.0.0.1',
    CHAT_SECRET: 'shared'
  })
  assert.equal(
    fpOnly.some((w) => w.includes('no root is pinned yet')),
    false
  )
})

test('startupWarnings: ALLOW_NONE is warned as a gate without device proof', () => {
  const warnings = startupWarnings({
    NODE_ENV: 'production',
    ABUSE_REGISTRATION_GUARD: 'on',
    ABUSE_REQUIRE_ATTESTATION: 'on',
    ABUSE_ATTESTATION_ALLOW_UNVERIFIED_CHAIN: 'off',
    ABUSE_ATTESTATION_ALLOW_NONE: 'on',
    ABUSE_ATTESTATION_ROOTS_FILE: '/etc/nyx/attestation-roots.pem',
    ADMIN_CLEANUP_SECRET: 'dedicated',
    ADMIN_CLEANUP_IP_ALLOWLIST: '10.0.0.1',
    CHAT_SECRET: 'shared'
  })

  assert.equal(
    warnings.some((w) => w.includes('ABUSE_ATTESTATION_ALLOW_NONE=on')),
    true
  )
  assert.equal(
    warnings.some((w) => w.includes('no root is pinned yet')),
    false
  )
  assert.equal(
    warnings.some((w) => w.includes('DIMATIKAN')),
    false
  )
})

test('startupWarnings: ALLOW_UNATTESTED is warned (accounts without proof, sandbox stays on)', () => {
  const warnings = startupWarnings({
    NODE_ENV: 'production',
    ABUSE_REGISTRATION_GUARD: 'on',
    ABUSE_REQUIRE_ATTESTATION: 'on',
    ABUSE_ATTESTATION_ALLOW_UNVERIFIED_CHAIN: 'off',
    ABUSE_ATTESTATION_ALLOW_UNATTESTED: 'on',
    ABUSE_ATTESTATION_ROOTS_FILE: '/etc/nyx/attestation-roots.pem',
    ADMIN_CLEANUP_SECRET: 'dedicated',
    ADMIN_CLEANUP_IP_ALLOWLIST: '10.0.0.1',
    CHAT_SECRET: 'shared'
  })

  assert.equal(
    warnings.some((w) => w.includes('ABUSE_ATTESTATION_ALLOW_UNATTESTED=on')),
    true
  )
  assert.equal(
    warnings.some((w) => w.includes('isVerified=false')),
    true
  )
})

test('startupWarnings: disabled chain verification is warned as a security hole', () => {
  const warnings = startupWarnings({
    NODE_ENV: 'production',
    ABUSE_REGISTRATION_GUARD: 'on',
    ABUSE_REQUIRE_ATTESTATION: 'on',
    ABUSE_ATTESTATION_ALLOW_UNVERIFIED_CHAIN: 'on',
    ADMIN_CLEANUP_SECRET: 'dedicated',
    ADMIN_CLEANUP_IP_ALLOWLIST: '10.0.0.1',
    CHAT_SECRET: 'shared'
  })
  assert.equal(
    warnings.some((w) => w.includes('attestation chain verification is DISABLED')),
    true
  )
  assert.equal(
    warnings.some((w) => w.includes('no root is pinned yet')),
    false
  )
})
