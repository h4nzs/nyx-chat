// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { planDeviceLogoutKick } from '../src/utils/logoutKick.js'

test('kick /logout carries deviceId from the refresh token', () => {
  const plan = planDeviceLogoutKick({ userId: 'u1', deviceId: 'dev-1', reason: 'logout' })
  assert.deepEqual(plan, { userId: 'u1', deviceId: 'dev-1', reason: 'logout' })
})

test('unknown deviceId → NO kick (do not log out all devices)', () => {
  for (const deviceId of [null, undefined, '', '   ']) {
    assert.equal(
      planDeviceLogoutKick({ userId: 'u1', deviceId }),
      null,
      `deviceId=${JSON.stringify(deviceId)} must not produce a kick`,
    )
  }
})

test('empty userId → no kick', () => {
  assert.equal(planDeviceLogoutKick({ deviceId: 'dev-1' }), null)
  assert.equal(planDeviceLogoutKick({ userId: '', deviceId: 'dev-1' }), null)
})

test('/logout uses the planner and sends a device-scoped kick', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../src/routes/auth.ts', import.meta.url)),
    'utf8',
  )
  const start = source.indexOf("router.post('/logout'")
  assert.ok(start >= 0, "POST /logout handler not found in routes/auth.ts")
  const end = source.indexOf('router.get(', start)
  const block = source.slice(start, end > start ? end : undefined)

  assert.match(block, /planDeviceLogoutKick\(/, '/logout must use the device-scoped planner')
  assert.match(
    block,
    /emitEventToUser\(\s*kick\.userId,\s*'force_logout',\s*\{ reason: kick\.reason, deviceId: kick\.deviceId \},\s*kick\.deviceId,?\s*\)/,
    'force_logout must target kick.deviceId',
  )
  assert.match(
    block,
    /sendJsonToUser\(\s*kick\.userId,\s*TransportOpCode\.KICK,\s*\{ reason: 'LOGOUT', deviceId: kick\.deviceId \},\s*false,\s*kick\.deviceId,?\s*\)/,
    'KICK must target kick.deviceId',
  )
})
