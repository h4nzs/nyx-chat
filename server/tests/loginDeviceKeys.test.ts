// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const source = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/routes/auth.ts'),
  'utf8'
)

test('login rejects changed identity keys for an existing device before writing', () => {
  const start = source.indexOf("router.post(\n  '/login',")
  const end = source.indexOf('router.post(', start + 20)
  assert.ok(start >= 0 && end > start)
  const login = source.slice(start, end)

  assert.match(login, /device &&\s*identityKeysChanged\(previousIdentity/)
  assert.match(login, /new ApiError\([\s\S]{0,80}'DEVICE_KEY_MISMATCH/)
  const check = login.indexOf('DEVICE_KEY_MISMATCH')
  const update = login.indexOf('prisma.device.update(')
  assert.ok(check > 0 && update > check, 'the mismatch check runs before the device update')
})

test('issueTokens returns the same familyId saved on the refresh row', () => {
  const issueStart = source.indexOf('export async function issueTokens(')
  const issueEnd = source.indexOf('async function verifyTurnstileToken', issueStart)
  assert.ok(issueStart >= 0 && issueEnd > issueStart)
  const issue = source.slice(issueStart, issueEnd)

  assert.ok(
    issue.indexOf('const tokenFamilyId = familyId || crypto.randomUUID()') <
      issue.indexOf('prisma.refreshToken.create('),
    'one familyId is created before the refresh row'
  )
  assert.match(issue, /return \{ access, refresh, familyId: tokenFamilyId \}/)
  assert.doesNotMatch(issue, /familyId: familyId \|\| crypto\.randomUUID\(\)/)
})
