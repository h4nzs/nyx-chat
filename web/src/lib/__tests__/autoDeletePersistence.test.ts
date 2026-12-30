// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { captureAutoDelete, captureExpireTimer, captureSilent } from '../messagePipeline'

describe('captureExpireTimer', () => {
  it('stores the duration in seconds, sets autoDelete, and removes the field', () => {
    const parsed: Record<string, unknown> = { text: 'halo', expireTimer: 60 }
    const target: { expireTimer?: number; autoDelete?: boolean } = {}
    captureExpireTimer(parsed, target)
    expect(target.expireTimer).toBe(60)
    expect(target.autoDelete).toBe(true)
    expect('expireTimer' in parsed).toBe(false)
  })

  it('ignores invalid values but still removes the field', () => {
    const parsed: Record<string, unknown> = { text: 'halo', expireTimer: -5 }
    const target: { expireTimer?: number; autoDelete?: boolean } = {}
    captureExpireTimer(parsed, target)
    expect(target.expireTimer).toBeUndefined()
    expect(target.autoDelete).toBeUndefined()
    expect('expireTimer' in parsed).toBe(false)
  })
})

describe('captureSilent', () => {
  it('sets isSilent for a whisper payload and removes the field', () => {
    const parsed: Record<string, unknown> = { text: 'psst', silent: true }
    const target: { isSilent?: boolean } = {}
    captureSilent(parsed, target)
    expect(target.isSilent).toBe(true)
    expect('silent' in parsed).toBe(false)
  })

  it('ignores other values but still removes the field', () => {
    const parsed: Record<string, unknown> = { text: 'halo', silent: false }
    const target: { isSilent?: boolean } = {}
    captureSilent(parsed, target)
    expect(target.isSilent).toBeUndefined()
    expect('silent' in parsed).toBe(false)
  })
})

describe('captureAutoDelete', () => {
  it('copies the boolean flag then removes the field from parsed', () => {
    const parsed: Record<string, unknown> = { text: 'halo', autoDelete: true }
    const target: { autoDelete?: boolean } = {}
    captureAutoDelete(parsed, target)
    expect(target.autoDelete).toBe(true)
    expect('autoDelete' in parsed).toBe(false)
  })

  it('accepts the string representation "true"', () => {
    const target: { autoDelete?: boolean } = {}
    captureAutoDelete({ autoDelete: 'true' }, target)
    expect(target.autoDelete).toBe(true)
  })

  it('ignores other values but still removes the field', () => {
    const parsed: Record<string, unknown> = { autoDelete: false }
    const target: { autoDelete?: boolean } = {}
    captureAutoDelete(parsed, target)
    expect(target.autoDelete).toBeUndefined()
    expect('autoDelete' in parsed).toBe(false)
  })

  it('keeps text payload collapse working after the field is dropped', () => {
    const parsed: Record<string, unknown> = { text: 'halo', autoDelete: true }
    const target: { autoDelete?: boolean } = {}
    delete parsed.profileKey
    captureAutoDelete(parsed, target)
    expect(Object.keys(parsed).length).toBe(1)
    expect(String(parsed.text)).toBe('halo')
  })
})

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

const { fakeMessages } = vi.hoisted(() => ({ fakeMessages: makeMessagesTable() }))

vi.mock('@lib/storage/sqliteMessages', async () => {
  const { memoryMessageModule } = await import('./helpers/memoryMessageModule')
  return memoryMessageModule(fakeMessages._rows as never)
})

vi.mock('@lib/keychainDb', () => ({
  AT_REST_PREFIX: 'ENC1:',
  encryptValueAtRest: vi.fn(
    async (value: string) => 'ENC1:' + Buffer.from(value, 'utf8').toString('base64')
  ),
  decryptValueAtRest: vi.fn(async (stored: string) =>
    stored.startsWith('ENC1:') ? Buffer.from(stored.slice(5), 'base64').toString('utf8') : null
  )
}))

const { shadowVault } = await import('@lib/shadowVaultDb')

const baseTombstone = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  conversationId: 'c1',
  content: null,
  createdAt: '2026-10-08T10:00:00.000Z',
  senderId: 'u1',
  isDeletedLocal: true,
  ...extra
})

beforeEach(() => fakeMessages._rows.clear())

describe('ShadowVault — auto-delete marker persistence (BUGFIX 2026-10-18)', () => {
  it('stores the flag sealed and returns it as true', async () => {
    await shadowVault.upsertMessages([baseTombstone('m1', { autoDelete: true }) as never])

    const raw = String(fakeMessages._rows.get('m1')?.autoDelete ?? '')
    expect(raw.startsWith('ENC1:')).toBe(true)
    expect(raw).not.toBe('true')

    const restored = await shadowVault.getMessagesByConversation('c1', 50)
    expect(restored[0]!.autoDelete).toBe(true)
  })

  it('old row without the column = not auto-delete', async () => {
    fakeMessages._rows.set('m-legacy', {
      id: 'm-legacy',
      conversationId: 'c1',
      content: null,
      createdAt: '2026-10-08T09:00:00.000Z',
      senderId: 'u2',
      isDeletedLocal: true
    })
    await shadowVault.normalizeOrderIndex()

    const restored = await shadowVault.getMessagesByConversation('c1', 50)
    const legacy = restored.find((m) => m.id === 'm-legacy')
    expect(legacy).toBeTruthy()
    expect(legacy!.autoDelete).toBe(false)
  })

  it('update without the flag keeps the stored value', async () => {
    await shadowVault.upsertMessages([baseTombstone('m1', { autoDelete: true }) as never])
    const firstRaw = fakeMessages._rows.get('m1')?.autoDelete

    await shadowVault.upsertMessages([baseTombstone('m1') as never])

    expect(fakeMessages._rows.get('m1')?.autoDelete).toBe(firstRaw)
    const restored = await shadowVault.getMessagesByConversation('c1', 50)
    expect(restored[0]!.autoDelete).toBe(true)
  })

  it('stores the timer notice flag sealed and returns it', async () => {
    await shadowVault.upsertMessages([baseTombstone('notice1', { isTimerNotice: true }) as never])

    const raw = String(fakeMessages._rows.get('notice1')?.isTimerNotice ?? '')
    expect(raw.startsWith('ENC1:')).toBe(true)

    const restored = await shadowVault.getMessagesByConversation('c1', 50)
    expect(restored[0]!.isTimerNotice).toBe(true)
  })

  it('stores the silent (whisper) flag sealed and returns it', async () => {
    await shadowVault.upsertMessages([baseTombstone('whisper1', { isSilent: true }) as never])

    const raw = String(fakeMessages._rows.get('whisper1')?.isSilent ?? '')
    expect(raw.startsWith('ENC1:')).toBe(true)

    const restored = await shadowVault.getMessagesByConversation('c1', 50)
    expect(restored[0]!.isSilent).toBe(true)
  })
})
