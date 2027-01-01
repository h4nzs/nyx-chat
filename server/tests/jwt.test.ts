// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  signAccessToken,
  signRefreshToken,
  signTransportTicket,
  verifyJwt,
  verifyTypedToken,
  newJti,
  refreshExpiryDate
} from '../src/utils/jwt.js'
import jwt from 'jsonwebtoken'
import { env } from '../src/config.js'

test('sign + verify access token roundtrip', () => {
  const token = signAccessToken({ id: 'user-1', role: 'USER', deviceId: 'dev-1', jti: 'jti-1' })
  const payload = verifyJwt(token)
  assert.ok(payload && typeof payload === 'object')
  assert.equal((payload as Record<string, unknown>).id, 'user-1')
  assert.equal((payload as Record<string, unknown>).deviceId, 'dev-1')
  assert.equal((payload as Record<string, unknown>).jti, 'jti-1')
  assert.equal((payload as Record<string, unknown>).typ, 'access')
  assert.equal(
    typeof (payload as Record<string, unknown>).iatMs,
    'number',
    'ms claim for same-second revoke'
  )
})

test('a refresh token cannot pass as an access token', () => {
  const refresh = signRefreshToken({ sub: 'user-1', deviceId: 'dev-1' })
  assert.equal(verifyTypedToken(refresh, ['access']), null)
  assert.equal(verifyTypedToken(refresh, ['ohttp']), null)
  assert.ok(verifyTypedToken(refresh, ['refresh']))
})

test('an access token cannot pass as a refresh token', () => {
  const access = signAccessToken({ id: 'user-1', deviceId: 'dev-1' })
  assert.equal(verifyTypedToken(access, ['refresh']), null)
})

test('a token without typ is rejected by the typed gate', () => {
  const legacy = jwt.sign({ id: 'user-1', deviceId: 'dev-1' }, env.jwtSecret, { expiresIn: '1h' })
  assert.ok(verifyJwt(legacy), 'the generic verifier still decodes it')
  assert.equal(verifyTypedToken(legacy, ['access']), null)
})

test('expired token rejected (verifyJwt → null)', () => {
  const expired = signAccessToken({ id: 'u' }, { expiresIn: '-1s' })
  assert.equal(verifyJwt(expired), null)
})

test('a random token is rejected', () => {
  assert.equal(verifyJwt('not-a-real-token'), null)
})

test('transport ticket is short-lived & verifiable', () => {
  const ticket = signTransportTicket({ id: 'u1', deviceId: 'd1' })
  const payload = verifyJwt(ticket)
  assert.ok(payload && typeof payload === 'object')
  assert.equal((payload as Record<string, unknown>).deviceId, 'd1')
  assert.equal((payload as Record<string, unknown>).typ, 'transport')
  assert.equal(
    typeof (payload as Record<string, unknown>).iatMs,
    'number',
    'ms claim for the sidecar revocation watermark'
  )
  assert.equal(verifyTypedToken(ticket, ['access']), null)
})

test('newJti is unique', () => {
  assert.notEqual(newJti(), newJti())
})

test('refreshExpiryDate ~30 days ahead', () => {
  const now = Date.now()
  const exp = refreshExpiryDate().getTime()
  const days = (exp - now) / (1000 * 60 * 60 * 24)
  assert.ok(days > 29.9 && days <= 30.1)
})
