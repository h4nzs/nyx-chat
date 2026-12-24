// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  sealed: new Map<string, unknown>(),
  authFetch: vi.fn(),
  buildSealedItemForUser: vi.fn(
    async (_conversationId: string, userId: string, kind: string, content: string) => ({
      recipientTag: `tag-${userId}`,
      kind,
      payload: content
    })
  ),
  postOpaqueMailbox: vi.fn(async (_conversationId: string, items: unknown[]) => ({
    written: items.length
  }))
}))

vi.mock('@lib/storage/sealedKv', () => ({
  readSealedStringMap: async (key: string) =>
    (state.sealed.get(key) as Record<string, string> | undefined) ?? {},
  writeSealedStringMap: async (key: string, map: Record<string, string>) => {
    state.sealed.set(key, map)
  }
}))
vi.mock('@lib/api', () => ({ authFetch: (...args: unknown[]) => state.authFetch(...args) }))
vi.mock('@store/auth', () => ({
  useAuthStore: { getState: () => ({ user: { id: 'me' } }) }
}))
vi.mock('@lib/groupPseudonyms', () => ({
  deriveConversationToken: async () => 'A'.repeat(43)
}))
vi.mock('@lib/mailbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@lib/mailbox')>()
  return { ...actual, deriveMailboxTagSeed: async (token: string) => `grant:${token}` }
})
const PRIVATE_GRANT = 'P'.repeat(43)
vi.mock('@lib/mailboxGrantSecret', () => ({
  getOrCreateMailboxGrantToken: async () => PRIVATE_GRANT
}))
vi.mock('@lib/mailboxDelivery', () => ({
  buildSealedItemForUser: (...args: Parameters<typeof state.buildSealedItemForUser>) =>
    state.buildSealedItemForUser(...args),
  postOpaqueMailbox: (...args: Parameters<typeof state.postOpaqueMailbox>) =>
    state.postOpaqueMailbox(...args)
}))

const { rotateMyDirectMailboxToken, getMyDirectMailboxToken, resetDirectMailboxForTests } =
  await import('@lib/directMailbox')

beforeEach(() => {
  state.sealed.clear()
  state.authFetch.mockReset()
  state.buildSealedItemForUser.mockClear()
  state.postOpaqueMailbox.mockReset()
  state.postOpaqueMailbox.mockImplementation(async (_conversationId: string, items: unknown[]) => ({
    written: items.length
  }))
  resetDirectMailboxForTests()
})

describe('rotateMyDirectMailboxToken', () => {
  it('rolls back the local handle and tells the peer when the server sync fails', async () => {
    state.authFetch.mockRejectedValue(new Error('network'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await expect(rotateMyDirectMailboxToken('direct-1', 'peer')).rejects.toThrow('network')
    } finally {
      warn.mockRestore()
    }

    expect(await getMyDirectMailboxToken('direct-1')).toBeUndefined()
    expect(state.postOpaqueMailbox).toHaveBeenCalledTimes(2)
    const rollbackContent = JSON.parse(String(state.buildSealedItemForUser.mock.calls[1]![3]))
    expect(rollbackContent).toEqual({ v: 1, mailboxHandle: { token: null } })
  })
})
