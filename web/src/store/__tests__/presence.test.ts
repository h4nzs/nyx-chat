// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it } from 'vitest'
import { usePresenceStore } from '../presence'

describe('presence store', () => {
  beforeEach(() => {
    usePresenceStore.getState().clear()
  })

  it('maps opaque tags to local users for online and typing state', () => {
    const store = usePresenceStore.getState()
    store.applySnapshot(
      'c1',
      [
        { userId: 'u1', tag: 'tag-1' },
        { userId: 'u2', tag: 'tag-2' }
      ],
      ['tag-1']
    )

    expect([...usePresenceStore.getState().onlineUsers]).toEqual(['u1'])
    usePresenceStore
      .getState()
      .applyEvents('c1', [{ type: 'typing', tag: 'tag-2', isTyping: true }])
    expect(usePresenceStore.getState().typingIndicators).toEqual([
      { id: 'u2', conversationId: 'c1', isTyping: true }
    ])

    usePresenceStore.getState().applyEvents('c1', [
      { type: 'leave', tag: 'tag-1' },
      { type: 'typing', tag: 'tag-2', isTyping: false }
    ])
    expect(usePresenceStore.getState().onlineUsers.size).toBe(0)
    expect(usePresenceStore.getState().typingIndicators).toEqual([])
  })

  it('removing one conversation does not leak its users into the global presence', () => {
    usePresenceStore.getState().applySnapshot('c1', [{ userId: 'u1', tag: 'tag-1' }], ['tag-1'])
    usePresenceStore.getState().applySnapshot('c2', [{ userId: 'u2', tag: 'tag-2' }], ['tag-2'])
    usePresenceStore.getState().removeChannel('c1')
    expect([...usePresenceStore.getState().onlineUsers]).toEqual(['u2'])
  })
})
