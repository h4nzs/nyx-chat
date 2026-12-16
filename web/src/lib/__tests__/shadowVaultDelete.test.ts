// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest'

const kvRows = new Map<string, Uint8Array>()

const keyStore = {
  get: async (key: string) => kvRows.get(key),
  put: async (key: string, value: Uint8Array) => {
    kvRows.set(key, value)
  },
  delete: async (key: string) => {
    kvRows.delete(key)
  },
  keys: async (prefix?: string) =>
    [...kvRows.keys()].filter((key) => !prefix || key.startsWith(prefix)),
  clear: async () => {
    kvRows.clear()
  }
}

const fakeMessages = new Map<string, { id: string; conversationId: string }>()
const fakeConversations = new Map<string, { id: string }>()

vi.mock('@lib/storage/sqliteMessages', async () => {
  const { memoryMessageModule } = await import('./helpers/memoryMessageModule')
  return {
    ...memoryMessageModule(fakeMessages as never),
    openSqliteKeyStore: async () => keyStore
  }
})

vi.mock('@lib/storage/appStorage', () => ({
  getAppRow: async (table: string, id: string) =>
    table === 'conversations' ? fakeConversations.get(id) : undefined,
  putAppRow: async (table: string, id: string, row: { id: string }) => {
    if (table === 'conversations') fakeConversations.set(id, row)
  },
  deleteAppRow: async (table: string, id: string) => {
    if (table === 'conversations') fakeConversations.delete(id)
  },
  listAppRows: async (table: string) =>
    table === 'conversations' ? [...fakeConversations.values()] : [],
  putAppRows: async (table: string, rows: { id: string }[]) => {
    if (table === 'conversations') for (const row of rows) fakeConversations.set(row.id, row)
  },
  clearAppTable: async (table: string) => {
    if (table === 'conversations') fakeConversations.clear()
  }
}))

const { shadowVault } = await import('@lib/shadowVaultDb')

beforeEach(() => {
  fakeMessages.clear()
  fakeConversations.clear()
  kvRows.clear()
})

describe('shadowVault.deleteConversation', () => {
  it('deletes messages, crypto state, and conversation rows (regression: the conversation reappears after reload)', async () => {
    fakeMessages.set('m1', { id: 'm1', conversationId: 'conv_1' })
    fakeMessages.set('m2', { id: 'm2', conversationId: 'conv_1' })
    fakeMessages.set('m3', { id: 'm3', conversationId: 'conv_2' })
    fakeConversations.set('conv_1', { id: 'conv_1' })
    fakeConversations.set('conv_2', { id: 'conv_2' })

    const at = (label: string) => new TextEncoder().encode(label)
    kvRows.set('ratchet:conv_1', at('AAAA'))
    kvRows.set('ratchet:conv_2', at('BBBB'))
    kvRows.set('gs:conv_1', at('CCCC'))
    kvRows.set('gs:conv_2', at('DDDD'))
    kvRows.set('gr:conv_1_device', at('EEEE'))
    kvRows.set('gr:conv_2_device', at('FFFF'))
    kvRows.set('gskip:conv_1_device_1', at('GGGG'))
    kvRows.set('gskip:conv_2_device_1', at('HHHH'))

    await shadowVault.deleteConversation('conv_1')

    expect(fakeMessages.has('m1')).toBe(false)
    expect(fakeMessages.has('m2')).toBe(false)
    expect(fakeMessages.has('m3')).toBe(true)

    expect(kvRows.has('ratchet:conv_1')).toBe(false)
    expect(kvRows.has('gs:conv_1')).toBe(false)
    expect(kvRows.has('gr:conv_1_device')).toBe(false)
    expect(kvRows.has('gskip:conv_1_device_1')).toBe(false)
    expect(kvRows.has('ratchet:conv_2')).toBe(true)
    expect(kvRows.has('gs:conv_2')).toBe(true)
    expect(kvRows.has('gr:conv_2_device')).toBe(true)
    expect(kvRows.has('gskip:conv_2_device_1')).toBe(true)

    expect(fakeConversations.has('conv_1')).toBe(false)
    expect(fakeConversations.has('conv_2')).toBe(true)
  })

  it('does not throw for an unknown conversation', async () => {
    await expect(shadowVault.deleteConversation('ghost_conv')).resolves.toBeUndefined()
  })
})
