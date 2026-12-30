// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest'

const { rows } = vi.hoisted(() => ({ rows: new Map<string, unknown>() }))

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

vi.mock('../storage/sqliteMessages', () => ({
  openSqliteKvStore: async () => kv
}))

const { clearAppTable, getAppRow, listAppRows, putAppRow, putAppRows, replaceAppTableRows } =
  await import('../storage/appStorage')

describe('remaining app tables in KvStore SQLite', () => {
  beforeEach(() => {
    rows.clear()
  })

  it('conversations and profile cache use their own prefixes', async () => {
    await putAppRow('conversations', 'conv-1', { id: 'conv-1', isGroup: 'ENC1:x' })
    await putAppRow('profileCache', 'peer-1', { id: 'peer-1', name: 'Peer' })

    expect(rows.has('conversation:conv-1')).toBe(true)
    expect(rows.has('profile:peer-1')).toBe(true)
    expect((await getAppRow<{ id: string }>('conversations', 'conv-1'))?.id).toBe('conv-1')
    expect(await listAppRows('profileCache')).toEqual([{ id: 'peer-1', name: 'Peer' }])
  })

  it('story key and offline queue round-trip without Dexie', async () => {
    await putAppRow('storyKeys', 'story-1', { storyId: 'story-1', key: 'ENC1:k' })
    await putAppRows('offlineQueue', [
      { tempId: 2, data: { content: 'b' }, timestamp: 2 },
      { tempId: 1, data: { content: 'a' }, timestamp: 1 }
    ])

    expect((await getAppRow<{ key: string }>('storyKeys', 'story-1'))?.key).toBe('ENC1:k')
    expect(
      (await listAppRows<{ tempId: number }>('offlineQueue')).map((r) => r.tempId).sort()
    ).toEqual([1, 2])
  })

  it('story records, reads, lists and prefs stay in separate app tables', async () => {
    await putAppRow('storyKeys', 's1', { storyId: 's1', key: 'ENC1:k' })
    await putAppRow('stories', 's1', { id: 's1', data: 'ENC1:story' })
    await putAppRow('storyReads', 's1', { id: 's1', readAt: 1 })
    await putAppRow('storyLists', 'l1', { id: 'l1', name: 'Close' })
    await putAppRow('storyPrefs', 'myStory', { id: 'myStory', privacy: 'ONLY' })

    expect(rows.has('story:s1')).toBe(true)
    expect(rows.has('storyItem:s1')).toBe(true)
    expect(rows.has('storyRead:s1')).toBe(true)
    expect(rows.has('storyList:l1')).toBe(true)
    expect(rows.has('storyPref:myStory')).toBe(true)

    await clearAppTable('stories')
    expect(await getAppRow('storyKeys', 's1')).toBeDefined()
    expect(await getAppRow('stories', 's1')).toBeUndefined()
  })

  it('replace deletes only the rows of the target table', async () => {
    await putAppRow('conversations', 'old', { id: 'old' })
    await putAppRow('storyKeys', 'keep', { storyId: 'keep', key: 'ENC1:k' })

    await replaceAppTableRows('conversations', [{ id: 'new' }])

    expect(await getAppRow('conversations', 'old')).toBeUndefined()
    expect((await getAppRow<{ id: string }>('conversations', 'new'))?.id).toBe('new')
    expect(await getAppRow('storyKeys', 'keep')).toBeDefined()

    await clearAppTable('storyKeys')
    expect(rows.has('story:keep')).toBe(false)
  })
})
