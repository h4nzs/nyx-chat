// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { viewOnceErasedFields, viewOnceSenderErasedFields } from '../viewOnce'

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
  encryptValueAtRest: vi.fn(
    async (value: string) => 'ENC1:' + Buffer.from(value, 'utf8').toString('base64')
  ),
  decryptValueAtRest: vi.fn(async (stored: string) =>
    stored.startsWith('ENC1:') ? Buffer.from(stored.slice(5), 'base64').toString('utf8') : null
  )
}))

vi.mock('@lib/sodiumInitializer', () => ({
  getSodium: vi.fn(async () => ({
    crypto_generichash: () => new Uint8Array(32),
    to_base64: (bytes: Uint8Array) => Buffer.from(bytes).toString('base64'),
    base64_variants: { URLSAFE_NO_PADDING: 1 }
  }))
}))

vi.mock('@store/auth', () => {
  const privateKey = new Uint8Array(32)
  return {
    useAuthStore: {
      getState: () => ({
        getPqEncryptionKeyPair: async () => ({ publicKey: new Uint8Array(32), privateKey })
      })
    }
  }
})

vi.mock('@lib/crypto-worker-proxy', () => ({
  workerXChaChaSeal: vi.fn(
    async (_key: string, text: string) => 'VAULT:' + Buffer.from(text, 'utf8').toString('base64')
  ),
  workerXChaChaOpen: vi.fn(async (_key: string, encrypted: string) =>
    encrypted.startsWith('VAULT:')
      ? Buffer.from(encrypted.slice(6), 'base64').toString('utf8')
      : null
  )
}))

const { shadowVault } = await import('@lib/shadowVaultDb')

const base = {
  id: 'm1',
  conversationId: 'c1',
  senderId: 'u1',
  createdAt: '2026-12-01T10:00:00.000Z',
  sentAt: 1,
  isViewOnce: true
}

beforeEach(() => fakeMessages._rows.clear())

describe('ShadowVault — view-once state persistence', () => {
  it('keeps only the remote cleanup fields for a sent view-once', async () => {
    await shadowVault.upsertMessages([
      {
        ...base,
        content: '{"type":"file"}',
        fileUrl: 'https://r2.example/a.enc',
        fileKey: 'k',
        fileKeyToken: 'token',
        fileName: 'a.png',
        ...viewOnceSenderErasedFields()
      } as never
    ])

    const [restored] = await shadowVault.getMessagesByConversation('c1', 50)
    expect(restored?.isViewOnce).toBe(true)
    expect(restored?.content).toBeNull()
    expect(restored?.fileUrl).toBe('https://r2.example/a.enc')
    expect(restored?.fileKeyToken).toBe('token')
    expect(restored?.fileKey).toBeUndefined()
    expect(restored?.isViewed).toBe(false)
  })

  it('restores opened status and drops file metadata after an open', async () => {
    await shadowVault.upsertMessages([
      {
        ...base,
        content: '{"type":"file"}',
        fileUrl: 'https://r2.example/a.enc',
        fileKey: 'k',
        fileKeyToken: 'token',
        fileName: 'a.png'
      } as never
    ])

    await shadowVault.upsertMessages([
      { ...base, ...viewOnceErasedFields('opened'), fileUrl: 'https://r2.example/a.enc' } as never
    ])

    const [restored] = await shadowVault.getMessagesByConversation('c1', 50)
    expect(restored?.isViewed).toBe(true)
    expect(restored?.viewOnceState).toBe('opened')
    expect(restored?.isDeletedLocal).toBe(false)
    expect(restored?.fileUrl).toBeUndefined()
    expect(restored?.fileKeyToken).toBeUndefined()
  })
})
