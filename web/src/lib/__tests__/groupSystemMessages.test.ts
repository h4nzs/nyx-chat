// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'
import { parseGroupSystemEvent, parseGroupSystemPayload } from '../groupSystemMessages'

describe('groupSystemMessages parser', () => {
  it('parses group system events and rejects malformed payloads', () => {
    const event = {
      id: 'event_12345678',
      at: 1_700_000_000_000,
      kind: 'member_added',
      userIds: ['u1', 'u2']
    }
    expect(parseGroupSystemEvent(event)).toEqual(event)
    expect(parseGroupSystemPayload(JSON.stringify({ type: 'group_system', event }))).toEqual(event)
    expect(
      parseGroupSystemPayload(
        JSON.stringify({ type: 'group_system', event: { ...event, id: 'bad' } })
      )
    ).toBeNull()
    expect(
      parseGroupSystemPayload(
        JSON.stringify({ type: 'group_system', event: { ...event, userIds: [] } })
      )
    ).toBeNull()
    expect(
      parseGroupSystemPayload(
        JSON.stringify({ type: 'group_system', event: { ...event, at: 9e15 } })
      )
    ).toBeNull()
    expect(parseGroupSystemPayload('{"type":"other"}')).toBeNull()
    expect(parseGroupSystemPayload('not json')).toBeNull()
  })

  it('validates role, title, and permissions event fields', () => {
    expect(
      parseGroupSystemEvent({
        id: 'event_12345678',
        at: 1,
        kind: 'role_changed',
        userId: 'u1',
        role: 'OWNER'
      })
    ).toMatchObject({ kind: 'role_changed', role: 'OWNER' })
    expect(
      parseGroupSystemEvent({
        id: 'event_12345678',
        at: 1,
        kind: 'role_changed',
        userId: 'u1',
        role: 'SUPERADMIN'
      })
    ).toBeNull()
    expect(
      parseGroupSystemEvent({
        id: 'event_12345678',
        at: 1,
        kind: 'title_changed',
        title: 'x'.repeat(257)
      })
    ).toBeNull()
    expect(
      parseGroupSystemEvent({
        id: 'event_12345678',
        at: 1,
        kind: 'permissions_changed'
      })
    ).toMatchObject({ kind: 'permissions_changed' })
  })
})
