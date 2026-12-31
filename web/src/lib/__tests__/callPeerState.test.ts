// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect } from 'vitest'
import { createCallPeerState } from '../callPeerState'

describe('createCallPeerState', () => {
  it('keeps retrying invitees who have not answered or were pruned', () => {
    const state = createCallPeerState(2_000)
    state.setInvitees(['a', 'b', 'c', 'd'])
    state.markAccepted('a')
    state.exclude('d')
    state.forget('c')

    expect(state.pendingInvitees()).toEqual(['b', 'c'])
    expect(state.unaccepted(['a', 'b', 'c'])).toEqual(['b', 'c'])
  })

  it('treats a connected or invited unaccepted peer as pending', () => {
    const state = createCallPeerState(2_000)
    state.setInvitees(['a', 'b'])
    state.markAccepted('a')
    state.exclude('b')

    expect(state.isPendingInvite('a', true)).toBe(false)
    expect(state.isPendingInvite('b', true)).toBe(false)
    expect(state.isPendingInvite('c', true)).toBe(true)
    expect(state.isPendingInvite('a', false)).toBe(false)
    expect(state.isInvitee('b')).toBe(true)
    expect(state.isExcluded('b')).toBe(true)
  })

  it('throttles key requests per peer', () => {
    const state = createCallPeerState(2_000)

    expect(state.beginKeyRequest('a', 1_000)).toBe(true)
    expect(state.beginKeyRequest('a', 2_500)).toBe(false)
    expect(state.beginKeyRequest('a', 3_000)).toBe(true)
    expect(state.beginKeyRequest('b', 3_000)).toBe(true)
  })

  it('clears accepted, excluded and throttle state', () => {
    const state = createCallPeerState(2_000)
    state.setInvitees(['a'])
    state.markAccepted('a')
    state.exclude('a')
    state.beginKeyRequest('a', 1_000)
    state.clear()

    expect(state.isAccepted('a')).toBe(false)
    expect(state.isExcluded('a')).toBe(false)
    expect(state.isInvitee('a')).toBe(false)
    expect(state.beginKeyRequest('a', 1_100)).toBe(true)
  })
})
