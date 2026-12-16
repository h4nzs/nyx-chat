// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect } from 'vitest'
import { isForceLogoutForThisDevice, classifyKickPayload } from '../forceLogout'

describe('isForceLogoutForThisDevice', () => {
  it('matching deviceId → applies', () => {
    expect(isForceLogoutForThisDevice('dev-a', 'dev-a')).toBe(true)
  })

  it('different deviceId → ignored (other devices are not logged out)', () => {
    expect(isForceLogoutForThisDevice('dev-b', 'dev-a')).toBe(false)
  })

  it('event without deviceId (old server) → still applies', () => {
    expect(isForceLogoutForThisDevice(undefined, 'dev-a')).toBe(true)
    expect(isForceLogoutForThisDevice(null, 'dev-a')).toBe(true)
    expect(isForceLogoutForThisDevice('', 'dev-a')).toBe(true)
  })

  it('local deviceId unknown → do not hold back a possibly valid logout', () => {
    expect(isForceLogoutForThisDevice('dev-b', null)).toBe(true)
    expect(isForceLogoutForThisDevice('dev-b', undefined)).toBe(true)
    expect(isForceLogoutForThisDevice('dev-b', '')).toBe(true)
  })
})

describe('classifyKickPayload', () => {
  it('kick this device (revoke session) → force_logout with full payload', () => {
    const payload = { reason: 'SESSION_REVOKED', deviceId: 'dev-a', message: 'logged in elsewhere' }
    expect(classifyKickPayload(payload, 'dev-a')).toEqual({ action: 'force_logout', payload })
  })

  it('kick this device without reason (revoke via /api/sessions) → force_logout', () => {
    expect(classifyKickPayload({ deviceId: 'dev-a' }, 'dev-a')).toEqual({
      action: 'force_logout',
      payload: { deviceId: 'dev-a' }
    })
  })

  it('kick ANOTHER device → ignore (do not log out a device with a valid session)', () => {
    expect(
      classifyKickPayload({ reason: 'HARDWARE_MISMATCH', deviceId: 'dev-b' }, 'dev-a')
    ).toEqual({
      action: 'ignore',
      deviceId: 'dev-b'
    })
  })

  it('account payload (no deviceId, reason present) → auth:banned', () => {
    expect(classifyKickPayload({ reason: 'Account deleted' }, 'dev-a')).toEqual({
      action: 'auth_banned',
      reason: 'Account deleted'
    })
  })

  it('payload with no info / unreadable → force_logout (the server did close the session)', () => {
    expect(classifyKickPayload({}, 'dev-a')).toEqual({ action: 'force_logout', payload: {} })
    expect(classifyKickPayload(null, 'dev-a')).toEqual({ action: 'force_logout', payload: {} })
    expect(classifyKickPayload(undefined, 'dev-a')).toEqual({ action: 'force_logout', payload: {} })
  })

  it('local deviceId unknown → device-specific payload still applies', () => {
    expect(classifyKickPayload({ deviceId: 'dev-b' }, null)).toEqual({
      action: 'force_logout',
      payload: { deviceId: 'dev-b' }
    })
  })
})
