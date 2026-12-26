// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import {
  authCookieOptions,
  isEphemeralGuestSubject,
  revokeSessionAccess
} from '../src/utils/sessionUtils.js'
import { identityKey } from '../src/utils/redisIdentity.js'
import {
  deriveExpectedMailboxTag,
  deriveMailboxTagSeed,
  retainedHandleEpochs
} from '../src/utils/mailboxCredential.js'
import type { MembershipRevokeDb } from '../src/utils/routingIdentity.js'
import { env } from '../src/config.js'

const here = path.dirname(fileURLToPath(import.meta.url))

test('isEphemeralGuestSubject: only `guest_*` subjects are ephemeral', () => {
  assert.equal(isEphemeralGuestSubject('guest_ab12cd34'), true)
  assert.equal(isEphemeralGuestSubject('usr_ab12cd34'), false)
  assert.equal(
    isEphemeralGuestSubject('guest'),
    false,
    'without an underscore it is not a valid guest id'
  )
  assert.equal(isEphemeralGuestSubject('GUEST_ab12'), false)
  assert.equal(isEphemeralGuestSubject(undefined), false)
  assert.equal(isEphemeralGuestSubject(null), false)
  assert.equal(isEphemeralGuestSubject(42), false)
})

test('authCookieOptions: COOKIE_DOMAIN goes into the session cookie; empty = host-only', () => {
  const original = env.cookieDomain
  try {
    env.cookieDomain = undefined
    assert.equal(
      authCookieOptions().domain,
      undefined,
      'without COOKIE_DOMAIN the cookie stays host-only (right for single-domain self-host)'
    )

    env.cookieDomain = '.nyx.example'
    const options = authCookieOptions()
    assert.equal(options.domain, '.nyx.example')
    assert.equal(options.path, '/')
    assert.equal(options.httpOnly, true)
  } finally {
    env.cookieDomain = original
  }
})

test('revokeSessionAccess: ms watermark, access JTI blacklist, active device clear, mailbox items kept', async () => {
  const store = new Map<string, string>([[identityKey('active_device', 'u1'), 'd1']])
  const redis = {
    async setEx(key: string, _seconds: number, value: string) {
      store.set(key, value)
      return 'OK'
    },
    async del(key: string) {
      return store.delete(key) ? 1 : 0
    },
    async publish() {
      return 1
    }
  }
  const seed = deriveMailboxTagSeed('member-token-u1')
  const rows = [{ mailboxGrantHash: 'grant-hash-1', mailboxTagSeed: seed }]
  const deleted = {
    grants: [] as string[],
    credentialTags: [] as string[],
    itemTags: [] as string[]
  }
  const prisma = {
    userHiddenConversation: {
      async findMany() {
        return rows
      },
      async updateMany() {
        return { count: 1 }
      }
    },
    mailboxGrant: {
      async deleteMany(args: { where: { tokenHash: { in: string[] } } }) {
        deleted.grants = args.where.tokenHash.in
        return { count: deleted.grants.length }
      }
    },
    mailboxCredential: {
      async deleteMany(args: { where: { tag: { in: string[] } } }) {
        deleted.credentialTags = args.where.tag.in
        return { count: deleted.credentialTags.length }
      }
    },
    mailboxItem: {
      async deleteMany(args: { where: { recipientTag: { in: string[] } } }) {
        deleted.itemTags = args.where.recipientTag.in
        return { count: deleted.itemTags.length }
      }
    }
  }

  await revokeSessionAccess(
    { redis, prisma: prisma as unknown as MembershipRevokeDb },
    { userId: 'u1', accessJti: 'aj-1', scope: 'test', nowMs: 1_700_000_100_250 }
  )

  assert.equal(store.get(identityKey('tokens_revoked_after', 'u1')), '1700000100250')
  assert.equal(store.get('revoked_jti:aj-1'), '1')
  assert.equal(store.has(identityKey('active_device', 'u1')), false)
  assert.deepEqual(deleted.grants, ['grant-hash-1'])
  const expectedTags = retainedHandleEpochs()
    .map((epoch) => deriveExpectedMailboxTag({ tagSeed: seed, epoch }))
    .sort()
  assert.deepEqual([...deleted.credentialTags].sort(), expectedTags)
  assert.deepEqual(
    deleted.itemTags,
    [],
    'queued mailbox items must survive logout for the next login'
  )
})

test('guardrail: setting and clearing the session cookie use the same authCookieOptions()', () => {
  const sessionSrc = readFileSync(path.join(here, '../src/utils/sessionUtils.ts'), 'utf8')
  assert.match(
    sessionSrc,
    /export function clearAuthCookies[\s\S]{0,300}authCookieOptions\(\)/,
    'clearAuthCookies must use authCookieOptions()'
  )

  const authSrc = readFileSync(path.join(here, '../src/routes/auth.ts'), 'utf8')
  assert.match(
    authSrc,
    /function setAuthCookies[\s\S]{0,600}authCookieOptions\(\)/,
    'setAuthCookies must use authCookieOptions()'
  )
})

test('guardrail: /api/auth/refresh rejects guests WITHOUT clearAuthCookies', () => {
  const src = readFileSync(path.join(here, '../src/routes/auth.ts'), 'utf8')

  const guestBranch = src.indexOf('isEphemeralGuestSubject(payload.sub)')
  assert.ok(guestBranch > 0, 'the refresh route must use isEphemeralGuestSubject')

  const afterGuestBranch = src.slice(guestBranch)
  const nextClear = afterGuestBranch.indexOf('clearAuthCookies(res)')
  const guestThrow = afterGuestBranch.indexOf('Guest sessions are ephemeral')
  assert.ok(nextClear > guestThrow, 'clearAuthCookies must come after the guest branch')
})
