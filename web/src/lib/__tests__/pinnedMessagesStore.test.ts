// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest'

const kv = vi.hoisted(() => ({
  stored: null as unknown,
  writes: [] as unknown[]
}))

vi.mock('@lib/storage/sealedKv', () => ({
  readSealedJson: vi.fn(async () => kv.stored),
  writeSealedJson: vi.fn(async (_key: string, value: unknown) => {
    kv.stored = value
    kv.writes.push(value)
  })
}))

const { usePinnedMessagesStore } = await import('../../store/pinnedMessages')

beforeEach(() => {
  kv.stored = null
  kv.writes = []
  usePinnedMessagesStore.getState().reset()
})

describe('pinned messages store', () => {
  it('hydrates sealed entries and enforces the max pin limit', async () => {
    kv.stored = {
      c1: [{ messageId: 'old', pinnedAt: 50, expiresAt: null, pinnedBy: 'u1' }]
    }
    await usePinnedMessagesStore.getState().hydrate()
    expect(usePinnedMessagesStore.getState().byConversation.c1?.map((p) => p.messageId)).toEqual([
      'old'
    ])

    await usePinnedMessagesStore.getState().applyPin('c1', {
      messageId: 'm1',
      pinnedAt: 100,
      expiresAt: null,
      pinnedBy: 'u1'
    })
    await usePinnedMessagesStore.getState().applyPin('c1', {
      messageId: 'm2',
      pinnedAt: 200,
      expiresAt: null,
      pinnedBy: 'u2'
    })
    await usePinnedMessagesStore.getState().applyPin('c1', {
      messageId: 'm3',
      pinnedAt: 300,
      expiresAt: null,
      pinnedBy: 'u1'
    })
    expect(usePinnedMessagesStore.getState().byConversation.c1?.map((p) => p.messageId)).toEqual([
      'm1',
      'm2',
      'm3'
    ])
    expect(kv.stored).toMatchObject({
      c1: [{ messageId: 'm1' }, { messageId: 'm2' }, { messageId: 'm3' }]
    })
  })

  it('unpins one message, removes several, prunes expiry, and clears a conversation', async () => {
    const base = Date.now()
    await usePinnedMessagesStore.getState().applyPin('c1', {
      messageId: 'm1',
      pinnedAt: base + 100,
      expiresAt: null,
      pinnedBy: 'u1'
    })
    await usePinnedMessagesStore.getState().applyPin('c1', {
      messageId: 'm2',
      pinnedAt: base + 200,
      expiresAt: base + 500,
      pinnedBy: 'u1'
    })
    await usePinnedMessagesStore.getState().applyPin('c1', {
      messageId: 'm3',
      pinnedAt: base + 300,
      expiresAt: null,
      pinnedBy: 'u1'
    })

    await usePinnedMessagesStore.getState().unpin('c1', 'm1')
    expect(usePinnedMessagesStore.getState().byConversation.c1?.map((p) => p.messageId)).toEqual([
      'm2',
      'm3'
    ])

    await usePinnedMessagesStore.getState().pruneExpired(base + 600)
    expect(usePinnedMessagesStore.getState().byConversation.c1?.map((p) => p.messageId)).toEqual([
      'm3'
    ])

    await usePinnedMessagesStore.getState().applyPin('c1', {
      messageId: 'm4',
      pinnedAt: base + 700,
      expiresAt: null,
      pinnedBy: 'u1'
    })
    await usePinnedMessagesStore.getState().removeMessages('c1', ['m3', 'm4'])
    expect(usePinnedMessagesStore.getState().byConversation.c1).toBeUndefined()

    await usePinnedMessagesStore.getState().applyPin('c2', {
      messageId: 'x1',
      pinnedAt: 100,
      expiresAt: null,
      pinnedBy: 'u1'
    })
    await usePinnedMessagesStore.getState().clearConversation('c2')
    expect(usePinnedMessagesStore.getState().byConversation.c2).toBeUndefined()
  })
})
