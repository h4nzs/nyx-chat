// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest'

function makeMessagesTable() {
  const rows = new Map<string, Record<string, unknown>>()

  const selected = (selector: string, arg: unknown): Record<string, unknown>[] => {
    const all = [...rows.values()]
    if (selector === '[conversationId+orderBucketMs]') {
      const [convId, bucket] = arg as [string, unknown]
      const owned = all.filter(
        (r) => r.conversationId === convId && typeof r.orderBucketMs === 'number'
      )
      if (typeof bucket === 'number' && Number.isFinite(bucket)) {
        return owned.filter((r) => r.orderBucketMs === bucket)
      }
      return owned.sort((a, b) => (b.orderBucketMs as number) - (a.orderBucketMs as number))
    }
    return all.filter((r) => r.conversationId === arg)
  }

  const queried = (list: Record<string, unknown>[]) => {
    let filterFn: ((r: Record<string, unknown>) => boolean) | undefined
    let limitCount: number | null = null
    const api: Record<string, unknown> = {
      between: () => api,
      reverse: () => api,
      filter: (fn: (r: Record<string, unknown>) => boolean) => {
        filterFn = fn
        return api
      },
      limit: (n: number) => {
        limitCount = n
        return api
      },
      toArray: async () => {
        const out = list.filter((r) => (filterFn ? filterFn(r) : true))
        return limitCount === null ? out : out.slice(0, limitCount)
      },
      primaryKeys: async () => list.map((r) => r.id)
    }
    return api
  }

  return {
    _rows: rows,
    toArray: async () => [...rows.values()],
    get: async (id: string) => rows.get(id),
    bulkPut: async (items: Record<string, unknown>[]) => {
      for (const item of items) rows.set(item.id as string, item)
    },
    bulkDelete: async (ids: string[]) => {
      for (const id of ids) rows.delete(id)
    },
    where: (selector: string) => ({
      equals: (arg: unknown) => queried(selected(selector, arg)),
      between: (lower: unknown, _upper: unknown) => queried(selected(selector, lower))
    })
  }
}

const fakeMessages = makeMessagesTable()

vi.mock('@lib/storage/sqliteMessages', async () => {
  const { memoryMessageModule } = await import('./helpers/memoryMessageModule')
  return memoryMessageModule(fakeMessages._rows as never)
})

vi.mock('@lib/keychainDb', () => ({
  AT_REST_PREFIX: 'ENC1:',
  encryptValueAtRest: vi.fn(async (value: string) => {
    if (value.includes('SLOW')) await new Promise((resolve) => setTimeout(resolve, 20))
    return 'ENC1:' + Buffer.from(value, 'utf8').toString('base64')
  }),
  decryptValueAtRest: vi.fn(async (stored: string) =>
    stored.startsWith('ENC1:') ? Buffer.from(stored.slice(5), 'base64').toString('utf8') : null
  )
}))

const { shadowVault } = await import('@lib/shadowVaultDb')

const REACTION_USER = 'user-aaaa-1111'

const baseTombstone = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  conversationId: 'c1',
  content: null,
  createdAt: '2026-10-08T10:00:00.000Z',
  senderId: 'u1',
  isDeletedLocal: true,
  ...extra
})

const sampleReaction = {
  id: 'react-1',
  emoji: '👍',
  userId: REACTION_USER,
  isMessage: true
}

beforeEach(() => fakeMessages._rows.clear())

describe('ShadowVault — reaction persistence (BUGFIX 2026-10-18)', () => {
  it('writes reactions to the record and returns them on read', async () => {
    await shadowVault.upsertMessages([
      baseTombstone('m1', { reactions: [sampleReaction] }) as never
    ])

    const restored = await shadowVault.getMessagesByConversation('c1', 50)
    expect(restored).toHaveLength(1)
    expect(restored[0]!.reactions).toEqual([sampleReaction])
  })

  it('raw row is SEALED — emoji & userId are not plaintext', async () => {
    await shadowVault.upsertMessages([
      baseTombstone('m1', { reactions: [sampleReaction] }) as never
    ])

    const raw = String(fakeMessages._rows.get('m1')?.reactions ?? '')
    expect(raw.startsWith('ENC1:')).toBe(true)
    expect(raw).not.toContain('👍')
    expect(raw).not.toContain(REACTION_USER)
  })

  it('update without `reactions` keeps the stored reactions', async () => {
    await shadowVault.upsertMessages([
      baseTombstone('m1', { reactions: [sampleReaction] }) as never
    ])
    const firstRaw = fakeMessages._rows.get('m1')?.reactions

    await shadowVault.upsertMessages([baseTombstone('m1') as never])

    expect(fakeMessages._rows.get('m1')?.reactions).toBe(firstRaw)
    const restored = await shadowVault.getMessagesByConversation('c1', 50)
    expect(restored[0]!.reactions).toEqual([sampleReaction])
  })

  it('explicit `reactions: []` = cleared (unsend) → not revived', async () => {
    await shadowVault.upsertMessages([
      baseTombstone('m1', { reactions: [sampleReaction] }) as never
    ])
    await shadowVault.upsertMessages([baseTombstone('m1', { reactions: [] }) as never])

    const restored = await shadowVault.getMessagesByConversation('c1', 50)
    expect(restored[0]!.reactions).toEqual([])
  })

  it('serializes concurrent upserts for the same message (read-modify-write)', async () => {
    const slowReaction = { id: 'r-slow', emoji: '👍', userId: 'SLOW', isMessage: true }
    const fastReaction = { id: 'r-fast', emoji: '🔥', userId: 'FAST', isMessage: true }
    await Promise.all([
      shadowVault.upsertMessages([baseTombstone('m1', { reactions: [slowReaction] }) as never]),
      shadowVault.upsertMessages([baseTombstone('m1', { reactions: [fastReaction] }) as never])
    ])

    const restored = await shadowVault.getMessagesByConversation('c1', 50)
    expect(restored[0]!.reactions).toEqual([fastReaction])
  })

  it('a corrupt envelope only drops reactions — the row stays readable', async () => {
    fakeMessages._rows.set('m-broken', {
      id: 'm-broken',
      conversationId: 'c1',
      content: null,
      createdAt: '2026-10-08T09:00:00.000Z',
      senderId: 'u2',
      isDeletedLocal: true,
      reactions: 'ENC1:' + Buffer.from('{not json', 'utf8').toString('base64')
    })
    await shadowVault.normalizeOrderIndex()

    const restored = await shadowVault.getMessagesByConversation('c1', 50)
    expect(restored.find((m) => m.id === 'm-broken')).toBeTruthy()
    expect(restored[0]!.reactions).toBeUndefined()
  })
})
