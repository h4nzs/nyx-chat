// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import {
  authorizeAdminCleanup,
  parseAdminCleanupAllowlist,
  resolveAdminCleanupSecret,
  adminCleanupConfigWarnings
} from '../src/utils/adminCleanupAuth.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (p: string) => readFileSync(path.join(here, p), 'utf8')

test('parseAdminCleanupAllowlist: CSV trimmed, de-duplicated, case-folded, empty entries dropped', () => {
  assert.deepEqual(parseAdminCleanupAllowlist('10.0.0.1, 127.0.0.1 ,10.0.0.1,'), [
    '10.0.0.1',
    '127.0.0.1'
  ])
  assert.deepEqual(parseAdminCleanupAllowlist('2001:DB8::1'), ['2001:db8::1'])
  assert.deepEqual(parseAdminCleanupAllowlist('   '), [])
  assert.deepEqual(parseAdminCleanupAllowlist(undefined), [])
  assert.deepEqual(parseAdminCleanupAllowlist(null), [])
})

test('resolveAdminCleanupSecret: the dedicated secret wins, fallback is used when empty', () => {
  assert.deepEqual(
    resolveAdminCleanupSecret({ cleanupSecret: 'dedicated', chatSecret: 'shared' }),
    { secret: 'dedicated', dedicated: true }
  )
  assert.deepEqual(resolveAdminCleanupSecret({ cleanupSecret: '   ', chatSecret: 'shared' }), {
    secret: 'shared',
    dedicated: false
  })
  assert.deepEqual(resolveAdminCleanupSecret({}), { secret: null, dedicated: false })
})

test('authorizeAdminCleanup: correct key (dedicated secret) accepted', () => {
  const decision = authorizeAdminCleanup(
    { providedKey: 'long-secret', clientIp: '127.0.0.1' },
    { cleanupSecret: 'long-secret', chatSecret: 'other' }
  )
  assert.equal(decision.ok, true)
  assert.equal(decision.reason, 'ok')
  assert.equal(decision.dedicatedSecret, true)
})

test('authorizeAdminCleanup: correct key (CHAT_SECRET fallback) still accepted', () => {
  const decision = authorizeAdminCleanup(
    { providedKey: 'chat-secret' },
    { chatSecret: 'chat-secret' }
  )
  assert.equal(decision.ok, true)
  assert.equal(decision.dedicatedSecret, false)
})

test('authorizeAdminCleanup: WITHOUT any secret → always reject (fail-closed)', () => {
  for (const providedKey of ['', 'any-value', undefined]) {
    const decision = authorizeAdminCleanup({ providedKey }, {})
    assert.equal(decision.ok, false)
    assert.equal(decision.reason, 'secret-not-configured')
  }
})

test('authorizeAdminCleanup: wrong key / non-string rejected', () => {
  assert.equal(
    authorizeAdminCleanup({ providedKey: 'wrong' }, { cleanupSecret: 'right' }).reason,
    'bad-key'
  )
  assert.equal(
    authorizeAdminCleanup({ providedKey: ['right'] }, { cleanupSecret: 'right' }).reason,
    'bad-key'
  )
  assert.equal(
    authorizeAdminCleanup({ providedKey: 'right' }, { cleanupSecret: 'right-long' }).reason,
    'bad-key'
  )
})

test('authorizeAdminCleanup: IP allow-list rejected even with the right key', () => {
  const env = { cleanupSecret: 'k', ipAllowlist: '10.0.0.1, 192.168.1.5' }
  assert.equal(authorizeAdminCleanup({ providedKey: 'k', clientIp: '10.0.0.1' }, env).ok, true)
  assert.equal(
    authorizeAdminCleanup({ providedKey: 'k', clientIp: '203.0.113.9' }, env).reason,
    'ip-not-allowed'
  )
  assert.equal(authorizeAdminCleanup({ providedKey: 'k' }, env).reason, 'ip-not-allowed')
  assert.equal(
    authorizeAdminCleanup(
      { providedKey: 'k', clientIp: '203.0.113.9' },
      { cleanupSecret: 'k', ipAllowlist: '' }
    ).ok,
    true
  )
})

test('adminCleanupConfigWarnings: names real risks, silent when configuration is complete', () => {
  const complete = adminCleanupConfigWarnings({
    cleanupSecret: 'dedicated',
    chatSecret: 'shared',
    ipAllowlist: '10.0.0.1',
    nodeEnv: 'production'
  })

  assert.deepEqual(complete, [])

  const fallback = adminCleanupConfigWarnings({ chatSecret: 'shared', nodeEnv: 'production' })
  assert.equal(
    fallback.some((w) => w.includes('ADMIN_CLEANUP_SECRET is not set')),
    true
  )
  assert.equal(
    fallback.some((w) => w.includes('ADMIN_CLEANUP_IP_ALLOWLIST is empty')),
    true
  )

  const noSecret = adminCleanupConfigWarnings({ nodeEnv: 'production' })
  assert.equal(noSecret.length, 1)
  assert.match(noSecret[0], /ALWAYS reject/)
})

test('R6: template env (root + server) document both safety variables', () => {
  for (const p of ['../.env.example', '../../.env.example']) {
    const content = read(p)
    assert.match(content, /^ADMIN_CLEANUP_SECRET=/m, `${p} must include ADMIN_CLEANUP_SECRET`)
    assert.match(
      content,
      /^ADMIN_CLEANUP_IP_ALLOWLIST=/m,
      `${p} must include ADMIN_CLEANUP_IP_ALLOWLIST`
    )
  }
})
