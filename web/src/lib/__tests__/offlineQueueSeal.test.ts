// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi, afterEach } from 'vitest'

const rows = new Map<string, unknown>()
const kv = {
  get: async <T>(key: string) => rows.get(key) as T | undefined,
  put: async (item: { key: string; value: unknown }) => {
    rows.set(item.key, item.value)
  },
  delete: async (key: string) => {
    rows.delete(key)
  },
  deleteByPrefix: async (prefix: string) => {
    for (const key of rows.keys()) if (key.startsWith(prefix)) rows.delete(key)
  },
  clear: async () => {
    rows.clear()
  },
  keys: async () => [...rows.keys()]
}

vi.mock('../storage/sqliteMessages', () => ({ openSqliteKvStore: async () => kv }))
vi.mock('../keychainDb', () => ({
  AT_REST_PREFIX: 'ENC1:',
  encryptValueAtRest: vi.fn(
    async (value: string) => 'ENC1:' + Buffer.from(value, 'utf8').toString('base64')
  ),
  decryptValueAtRest: vi.fn(async (stored: string) =>
    stored.startsWith('ENC1:') ? Buffer.from(stored.slice(5), 'base64').toString('utf8') : null
  )
}))

const {
  addToQueue,
  getQueueItems,
  updateQueueAttempt,
  removeFromQueue,
  clearQueue,
  OFFLINE_QUEUE_MAX_ITEMS
} = await import('../offlineQueueDb')

afterEach(() => vi.restoreAllMocks())

describe('offlineQueueDb sealing', () => {
  it('stores the whole queue row sealed and round-trips it', async () => {
    rows.clear()
    await addToQueue('conv1', { content: 'ciphertext-SECRET' }, 7)

    const raw = rows.get('offline:7')
    expect(raw).toBeDefined()
    expect(JSON.stringify(raw)).not.toContain('ciphertext-SECRET')
    expect(JSON.stringify(raw)).not.toContain('conv1')

    const [item] = await getQueueItems()
    expect(item).toMatchObject({
      tempId: 7,
      conversationId: 'conv1',
      data: { content: 'ciphertext-SECRET' },
      attempt: 0
    })
  })

  it('updates the attempt with a retry deadline and clears sealed rows', async () => {
    rows.clear()
    await addToQueue('conv1', { content: 'x' }, 3)
    await updateQueueAttempt(3, 2, 123456)
    const [item] = await getQueueItems()
    expect(item?.attempt).toBe(2)
    expect(item?.nextRetryAt).toBe(123456)

    await removeFromQueue(3)
    expect(await getQueueItems()).toEqual([])

    await addToQueue('conv1', { content: 'y' }, 4)
    await clearQueue()
    expect(rows.size).toBe(0)
  })

  it('recovers a legacy plaintext row and rewrites it sealed', async () => {
    rows.clear()
    rows.set('offline:9', {
      tempId: 9,
      conversationId: 'conv1',
      data: { content: 'legacy-ciphertext' },
      timestamp: 5000,
      attempt: 2,
      nextRetryAt: 9000
    })

    const items = await getQueueItems()
    expect(items).toEqual([
      {
        tempId: 9,
        conversationId: 'conv1',
        data: { content: 'legacy-ciphertext' },
        timestamp: 5000,
        attempt: 2,
        nextRetryAt: 9000
      }
    ])
    const migrated = rows.get('offline:9') as { payload?: string }
    expect(typeof migrated.payload).toBe('string')
    expect(migrated.payload?.startsWith('ENC1:')).toBe(true)
    expect(JSON.stringify(migrated)).not.toContain('legacy-ciphertext')
  })

  it('caps stored rows and drops the oldest entries', async () => {
    rows.clear()
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => {
      now += 1
      return now
    })
    for (let i = 1; i <= OFFLINE_QUEUE_MAX_ITEMS + 2; i += 1) {
      await addToQueue('conv1', { content: `msg-${i}` }, i)
    }

    const items = await getQueueItems()
    expect(items).toHaveLength(OFFLINE_QUEUE_MAX_ITEMS)
    expect(items[0]?.tempId).toBe(3)
    expect(items[items.length - 1]?.tempId).toBe(OFFLINE_QUEUE_MAX_ITEMS + 2)
    expect(rows.has('offline:1')).toBe(false)
    expect(rows.has('offline:2')).toBe(false)
  })
})
