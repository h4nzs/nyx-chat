// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import {
  clearAtRestSecretCacheForTests,
  identifierLookupCandidates,
  pepperedIdentifier
} from '../src/utils/atRestSecrets.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (p: string) => readFileSync(path.join(here, p), 'utf8')

const clientArgon = (username: string) =>
  createHash('sha256').update(`NYX_BLIND_IDX_V1:${username.toLowerCase()}`).digest('base64url')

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

test('D6: a DB dump without the pepper cannot be enumerated with a username dictionary', async () => {
  const dictionary = ['alice', 'bob', 'carol', 'han', 'ken', 'admin']

  const stored = await withPepper('production-pepper-secret', () =>
    pepperedIdentifier(clientArgon('han'))
  )

  const attackerTable = await withPepper('pepper-tebakan', async () => {
    const map = new Map<string, string>()
    for (const candidate of dictionary) {
      map.set(pepperedIdentifier(clientArgon(candidate)), candidate)
    }
    return map
  })

  assert.equal(
    attackerTable.get(stored),
    undefined,
    'a dictionary without the pepper does not find the username'
  )
  assert.notEqual(stored, clientArgon('han'), 'raw client values are never stored')
})

test('D6: lookup stays deterministic with the same pepper (login does not break)', async () => {
  const clientValue = clientArgon('Han')
  const a = await withPepper('p', () => pepperedIdentifier(clientValue))
  const b = await withPepper('p', () => pepperedIdentifier(clientValue))
  assert.equal(a, b, 'same identifier → same index → lookup by equality still works')
})

test('D6: client echo (peppered hash-ID) still matches, without opening raw value lookup', async () => {
  const clientValue = clientArgon('shared-user')
  const pepperedByServer = await withPepper('p', () => pepperedIdentifier(clientValue))

  const candidates = await withPepper('p', () => identifierLookupCandidates(clientValue))
  assert.deepEqual(candidates, [pepperedByServer], 'client hash → one candidate (peppered)')

  const echoCandidates = await withPepper('p', () => identifierLookupCandidates(pepperedByServer))
  assert.deepEqual(echoCandidates, [pepperedByServer], 'a peppered echoed value matches the DB row')

  const rawCandidates = await withPepper('p', () => identifierLookupCandidates('shared-user'))
  assert.equal(
    rawCandidates.includes('shared-user'),
    false,
    'plaintext search is no longer supported'
  )
})

test('D6 wiring: register stores peppered, login/recovery/search use candidates', () => {
  const auth = read('../src/routes/auth.ts')
  const users = read('../src/routes/users.ts')

  assert.match(
    auth,
    /usernameHash: pepperedIdentifier\(usernameHash\)/,
    'register stores the peppered index'
  )
  assert.match(
    auth,
    /oprfIndex: searchOprfIndexForIdentifier\(usernameHash\)/,
    'register fills the hybrid OPRF index'
  )
  assert.match(
    auth,
    /if \(oprfIndex && oprfIndex !== user\.oprfIndex\)/,
    'login refreshes the old OPRF index, not only NULL rows'
  )
  assert.equal(
    (
      auth.match(
        /where: \{ usernameHash: \{ in: identifierLookupCandidates\(usernameHash\) \} \}/g
      ) || []
    ).length,
    3,
    'login + recovery-verify + register existence-check use candidates (3 sites)'
  )
  assert.doesNotMatch(
    auth,
    /where: \{ usernameHash \}/,
    'no direct lookup with a raw identifier (D6 regression)'
  )

  assert.match(
    auth,
    /recover_nonce:\$\{identifierLookupCandidates\(identifier\)\[0\]\}/,
    'the recovery nonce is keyed like the lookup candidates'
  )
  assert.match(auth, /consumeRecoveryNonce\(/, 'verify uses atomic nonce consumption')
  assert.match(
    auth,
    /identifierLookupCandidates\(usernameHash\)/,
    'verify accepts legacy/echo shapes'
  )
  assert.match(
    auth,
    /getDel: \(key\) => redisClient\.getDel\(key\)/,
    'the nonce is read and deleted atomically (GETDEL)'
  )

  assert.match(
    users,
    /\{ usernameHash: \{ in: identifierLookupCandidates\(q\) \} \}/,
    'user search uses candidates'
  )
  assert.match(users, /oprfIndex: q/, 'search also matches the OPRF index')
  assert.match(users, /isShareId\(q\)/, 'shareId (docs/28 §R5) is recognized separately')
  assert.match(
    users,
    /shareId: q\.trim\(\)/,
    'shareId is looked up in its own column, not the blind index'
  )
  assert.match(users, /isSearchableIdentifier\(q\)/, 'search accepts only identifier hashes')
  assert.match(
    users,
    /INVALID_IDENTIFIER_HASH/,
    'raw values are rejected before touching the DB (R5)'
  )
  assert.doesNotMatch(
    users,
    /SANDBOX_SEARCH_RESTRICTION/,
    'the old sandbox gate is replaced by stricter hash validation'
  )
})

test('D6 wiring: the client still sends Argon2id (the server peppers) — no client changes', () => {
  const register = read('../../web/src/pages/Register.tsx')
  const login = read('../../web/src/pages/Login.tsx')
  assert.match(
    register,
    /const usernameHash = await hashUsername\(username\)/,
    'the client still hashes the username locally'
  )
  assert.match(
    login,
    /const usernameHash = await hashUsername\(data\.a\)/,
    'client login is unchanged'
  )
  assert.doesNotMatch(
    register,
    /pepper|HMAC/i,
    'the client NEVER holds the pepper (server-side only)'
  )
})
