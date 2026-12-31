// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { asUserId } from '@nyx/shared'
import { IDLE_CALL_KEY_TTL_MS, useCallStore } from '../callStore'

describe('callStore ephemeral call key', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    useCallStore.getState().endCall()
  })

  afterEach(() => {
    useCallStore.getState().endCall()
    vi.useRealTimers()
  })

  it('clears an idle call key after the idle TTL', () => {
    useCallStore.getState().setCallKey('old-key')
    expect(useCallStore.getState().ephemeralCallKey).toBe('old-key')

    vi.advanceTimersByTime(IDLE_CALL_KEY_TTL_MS)

    expect(useCallStore.getState().ephemeralCallKey).toBeNull()
  })

  it('keeps the key during a call and clears it on hangup or idle', () => {
    useCallStore.getState().setCallKey('call-key')
    useCallStore.getState().setIncomingCall(asUserId('u1'), false, undefined, 'call-key', true)

    vi.advanceTimersByTime(IDLE_CALL_KEY_TTL_MS * 2)
    expect(useCallStore.getState().ephemeralCallKey).toBe('call-key')

    useCallStore.getState().endCall()
    expect(useCallStore.getState().ephemeralCallKey).toBeNull()

    useCallStore.getState().setCallKey('late-key')
    useCallStore.getState().setCallState('idle')
    expect(useCallStore.getState().ephemeralCallKey).toBeNull()
  })
})
