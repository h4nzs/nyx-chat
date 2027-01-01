// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = readFileSync(path.join(here, '../src/routes/auth.ts'), 'utf8')
const webauthnSource = readFileSync(path.join(here, '../src/routes/webauthn.ts'), 'utf8')
const loginPageSource = readFileSync(path.join(here, '../../web/src/pages/Login.tsx'), 'utf8')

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

test('webauthn login challenge is single-use and cleared on every attempt', () => {
  const optionsStart = webauthnSource.indexOf("router.get('/webauthn/login/options'")
  const verifyStart = webauthnSource.indexOf("router.post('/webauthn/login/verify'")
  assert.ok(optionsStart >= 0 && verifyStart > optionsStart)
  const options = webauthnSource.slice(optionsStart, verifyStart)
  assert.match(
    options,
    /storeAttestationChallenge\(\s*redisClient,\s*options\.challenge,\s*LOGIN_CHALLENGE_TTL_SECONDS\s*\)/
  )
  assert.match(options, /maxAge: LOGIN_CHALLENGE_TTL_SECONDS \* 1000/)

  const verify = webauthnSource.slice(verifyStart)
  const clearIdx = verify.indexOf("res.clearCookie('webauthn_challenge')")
  const consumeIdx = verify.indexOf('consumeAttestationChallenge(redisClient, challenge)')
  const verifyIdx = verify.indexOf('verifyAuthenticationResponse({')
  assert.ok(
    clearIdx > 0 && consumeIdx > clearIdx && verifyIdx > consumeIdx,
    'the cookie is cleared and the Redis challenge is consumed before verifying the assertion'
  )
  assert.match(
    verify,
    /if \(!challengeAlive\) throw new ApiError\(400, 'Challenge expired or missing\.'\)/
  )
})

test('webauthn login returns IDENTITY_RECOVERY_REQUIRED when no device binding matches', () => {
  assert.match(
    webauthnSource,
    /if \(!latestDevice\) throw new ApiError\(403, 'IDENTITY_RECOVERY_REQUIRED'\)/
  )
  assert.match(
    webauthnSource,
    /if \(!isDeviceBindingProven\(latestDevice[\s\S]{0,200}throw new ApiError\(403, 'IDENTITY_RECOVERY_REQUIRED'\)/
  )
  const biometric = loginPageSource.slice(
    loginPageSource.indexOf('async function handleBiometricLogin')
  )
  assert.match(
    biometric,
    /if \(err instanceof Error && err\.message === 'IDENTITY_RECOVERY_REQUIRED'\) \{\s*setShowRecoveryOptions\(true\)/
  )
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
