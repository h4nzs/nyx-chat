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
    return 'ENC1:' + Buffer.from(value, 'utf8').toString('base64')
  }),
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

const samplePoll = {
  question: 'Lunch?',
  options: ['Pizza', 'Sushi'],
  allowMultiple: true,
  authorId: 'author-1',
  votes: [{ userId: 'v1', optionIndexes: [0, 1], voteCount: 10 }],
  terminated: false
}

const pollMessage = (extra: Record<string, unknown> = {}) => ({
  id: 'poll-1',
  conversationId: 'c1',
  content: JSON.stringify({ type: 'poll', question: 'Lunch?', options: ['Pizza', 'Sushi'] }),
  createdAt: '2026-10-08T10:00:00.000Z',
  senderId: 'author-1',
  poll: samplePoll,
  ...extra
})

beforeEach(() => fakeMessages._rows.clear())

describe('ShadowVault — poll persistence', () => {
  it('writes poll create rows and restores poll state', async () => {
    await shadowVault.upsertMessages([pollMessage() as never])

    const restored = await shadowVault.getMessagesByConversation('c1', 50)
    expect(restored).toHaveLength(1)
    expect(restored[0]!.poll).toEqual(samplePoll)
    expect(restored[0]!.content).toContain('"type":"poll"')
  })

  it('raw row is sealed — question, options, and voter are not plaintext', async () => {
    await shadowVault.upsertMessages([pollMessage() as never])

    const raw = String(fakeMessages._rows.get('poll-1')?.poll ?? '')
    expect(raw.startsWith('ENC1:')).toBe(true)
    expect(raw).not.toContain('Lunch?')
    expect(raw).not.toContain('Pizza')
    expect(raw).not.toContain('v1')
  })

  it('updating votes keeps the sealed poll state', async () => {
    await shadowVault.upsertMessages([pollMessage() as never])
    const updatedPoll = {
      ...samplePoll,
      votes: [...samplePoll.votes, { userId: 'v2', optionIndexes: [1], voteCount: 5 }]
    }
    await shadowVault.upsertMessages([pollMessage({ poll: updatedPoll }) as never])

    const restored = await shadowVault.getMessagesByConversation('c1', 50)
    expect(restored[0]!.poll?.votes).toHaveLength(2)
    expect(restored[0]!.poll?.votes[1]).toEqual({
      userId: 'v2',
      optionIndexes: [1],
      voteCount: 5
    })
  })
})
