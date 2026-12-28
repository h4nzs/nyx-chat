// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest'

type Row = {
  id: string
  conversationId: string
  content: string | null
  createdAt?: string | null
  createdAtSealed?: string | null
  orderBucketMs?: number | null
  isDeletedLocal?: boolean | string
  isViewOnce?: boolean | string
  senderId?: string
}

const rows = new Map<string, Row>()
const decryptCalls: string[] = []

vi.mock('@lib/shadowVaultDb', () => ({
  shadowVault: {
    messages: {
      where: () => ({
        equals: (conversationId: string) => ({
          toArray: async () => [...rows.values()].filter((r) => r.conversationId === conversationId)
        })
      }),
      bulkGet: async (ids: string[]) => ids.map((id) => rows.get(id))
    }
  },
  decryptVaultText: vi.fn(async (encrypted: string) => {
    decryptCalls.push(encrypted)
    return encrypted.startsWith('PLAIN:') ? encrypted.slice(6) : null
  }),
  decryptVaultTexts: vi.fn(async (encrypted: (string | null | undefined)[]) =>
    encrypted.map((value) => {
      if (typeof value !== 'string') return null
      decryptCalls.push(value)
      return value.startsWith('PLAIN:') ? value.slice(6) : null
    })
  )
}))

vi.mock('@lib/storage/sqliteMessages', async () => {
  const { memoryMessageModule } = await import('../../lib/__tests__/helpers/memoryMessageModule')
  return memoryMessageModule(rows as never)
})

vi.mock('@lib/keychainDb', () => ({
  AT_REST_PREFIX: 'ENC1:',
  encryptValueAtRest: async (value: string) => `ENC1:${value}`,
  decryptValueAtRest: async (value: string) =>
    typeof value === 'string' && value.startsWith('ENC1:') ? value.slice(5) : null
}))

vi.mock('@lib/sodiumInitializer', () => ({
  getSodium: vi.fn(async () => ({
    to_hex: () => 'token',
    randombytes_buf: () => new Uint8Array(16)
  }))
}))

const { useMessageSearchStore, resetSearchIndexForTests } = await import('../messageSearch')

const message = (id: string, text: string | null, extra: Partial<Row> = {}): Row => ({
  id,
  conversationId: 'c1',
  content: text === null ? null : `PLAIN:${text}`,
  createdAt: '2026-09-01T10:00:00.000Z',
  orderBucketMs: 1791000000000,
  ...extra
})

const search = (query: string) => useMessageSearchStore.getState().searchMessages(query, 'c1')

beforeEach(() => {
  rows.clear()
  decryptCalls.length = 0
  resetSearchIndexForTests()
  useMessageSearchStore.setState({ searchResults: [], searchQuery: '', currentSearchToken: null })
})

describe('messageSearch + indeks in-memory', () => {
  it('returns the same results as the old substring search', async () => {
    rows.set('m1', message('m1', 'Hello world from Alice'))
    rows.set('m2', message('m2', 'unrelated'))
    rows.set('m3', message('m3', 'WORLD traveler'))

    await search('wor')
    expect(useMessageSearchStore.getState().searchResults.map((m) => m.id)).toEqual(['m1', 'm3'])

    await search('o wor')
    expect(useMessageSearchStore.getState().searchResults.map((m) => m.id)).toEqual(['m1'])

    await search('world')
    expect(useMessageSearchStore.getState().searchResults.map((m) => m.id)).toEqual(['m1', 'm3'])
  })

  it('does not re-decrypt unchanged rows on the next search', async () => {
    rows.set('m1', message('m1', 'secret project alpha'))
    rows.set('m2', message('m2', 'secret project beta'))

    await search('alpha')
    const afterFirst = decryptCalls.length
    expect(afterFirst).toBe(2)

    await search('beta')
    expect(decryptCalls.length - afterFirst).toBe(0)

    await search('alpha')
    expect(decryptCalls.length - afterFirst).toBe(0)
  })

  it('decrypts ONLY new rows after a message is added', async () => {
    rows.set('m1', message('m1', 'secret project alpha'))
    await search('alpha')
    const baseline = decryptCalls.length

    rows.set('m2', message('m2', 'secret project gamma'))
    await search('gamma')
    expect(decryptCalls.length - baseline).toBe(1)
    expect(useMessageSearchStore.getState().searchResults.map((m) => m.id)).toEqual(['m2'])
  })

  it('tombstone/unsend leaves the results, including changes made after indexing', async () => {
    rows.set('m1', message('m1', 'deleted message'))
    await search('deleted')
    expect(useMessageSearchStore.getState().searchResults.map((m) => m.id)).toEqual(['m1'])

    rows.set('m1', message('m1', null, { isDeletedLocal: 'ENC1:true' }))
    await search('deleted')
    expect(useMessageSearchStore.getState().searchResults).toEqual([])
  })

  it('view-once messages are not indexed (as before)', async () => {
    rows.set('m1', message('m1', 'view once', { isViewOnce: 'ENC1:true' }))
    rows.set('m2', message('m2', 'view once too'))
    await search('view')
    expect(useMessageSearchStore.getState().searchResults.map((m) => m.id)).toEqual(['m2'])
  })

  it('a query with no tokens (e.g. punctuation) falls back to a full scan as before', async () => {
    rows.set('m1', message('m1', 'important!!!'))
    rows.set('m2', message('m2', 'plain'))
    await search('!!!')
    expect(useMessageSearchStore.getState().searchResults.map((m) => m.id)).toEqual(['m1'])
  })

  it('rows deleted from the vault disappear from the index', async () => {
    rows.set('m1', message('m1', 'will be deleted'))
    rows.set('m2', message('m2', 'still here'))
    await search('deleted')
    expect(useMessageSearchStore.getState().searchResults.map((m) => m.id)).toEqual(['m1'])

    rows.delete('m1')
    await search('deleted')
    expect(useMessageSearchStore.getState().searchResults).toEqual([])
    await search('still')
    expect(useMessageSearchStore.getState().searchResults.map((m) => m.id)).toEqual(['m2'])
  })
})
