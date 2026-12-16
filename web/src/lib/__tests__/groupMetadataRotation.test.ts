// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect } from 'vitest'
import type { GroupMemberEntry } from '@nyx/shared'
import { buildRotatedGroupMetadata } from '@lib/groupMetadataRotation'

const existing = {
  v: 3 as const,
  generation: 5,
  title: 'Ops',
  authSecret: 'secret',
  participants: ['me', 'peer'],
  pseudonymMap: { pseudo_me: 'me', pseudo_peer: 'peer' },
  deliveryTokenMap: { me: 'tok-me', peer: 'tok-peer' },
  members: [
    { userId: 'me', role: 'OWNER', joinedAtGeneration: 1 },
    { userId: 'peer', role: 'ADMIN', joinedAtGeneration: 2 },
  ] as GroupMemberEntry[],
}

describe('buildRotatedGroupMetadata', () => {
  it('drops the old pseudonymMap so the map regenerates for the new roster', () => {
    const { metadata } = buildRotatedGroupMetadata(existing, ['me', 'peer', 'newbie'])
    expect(metadata.pseudonymMap).toBeUndefined()
  })

  it('adds a new member to participants + members (MEMBER, new generation)', () => {
    const { metadata, generation } = buildRotatedGroupMetadata(existing, ['me', 'peer', 'newbie'], {
      newbie: 'tok-newbie',
    })

    expect(generation).toBe(6)
    expect(metadata.participants).toEqual(['me', 'peer', 'newbie'])
    const members = metadata.members as GroupMemberEntry[]
    expect(members.map(m => m.userId)).toEqual(['me', 'peer', 'newbie'])
    expect(members.find(m => m.userId === 'newbie')).toEqual({
      userId: 'newbie',
      role: 'MEMBER',
      joinedAtGeneration: 6,
    })
  })

  it('keeps roles of old members and drops members who left', () => {
    const { metadata } = buildRotatedGroupMetadata(existing, ['me', 'newbie'])
    const members = metadata.members as GroupMemberEntry[]
    expect(members).toEqual([
      { userId: 'me', role: 'OWNER', joinedAtGeneration: 1 },
      { userId: 'newbie', role: 'MEMBER', joinedAtGeneration: 6 },
    ])
    expect(metadata.participants).toEqual(['me', 'newbie'])
  })

  it('does not raise generation in metadata (encrypt raises it exactly once)', () => {
    const { metadata, generation } = buildRotatedGroupMetadata(existing, ['me'])
    expect(metadata.generation).toBe(5)
    expect(generation).toBe(6)
    expect(metadata.v).toBe(3)
  })

  it('merges invite delivery tokens and keeps old tokens', () => {
    const { metadata } = buildRotatedGroupMetadata(existing, ['me', 'peer', 'newbie'], {
      newbie: 'tok-newbie',
    })
    expect(metadata.deliveryTokenMap).toEqual({
      me: 'tok-me',
      peer: 'tok-peer',
      newbie: 'tok-newbie',
    })
  })

  it('new token wins when the id matches (re-invite)', () => {
    const { metadata } = buildRotatedGroupMetadata(existing, ['me', 'peer'], { peer: 'tok-peer-2' })
    expect((metadata.deliveryTokenMap as Record<string, string>).peer).toBe('tok-peer-2')
  })
})
