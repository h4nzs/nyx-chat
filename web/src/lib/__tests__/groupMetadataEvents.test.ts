// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  conversations: [
    {
      id: 'group-1',
      isGroup: true,
      participants: [] as Array<{ id: string }>
    }
  ],
  authFetch: vi.fn(),
  buildSealedItemForUser: vi.fn(
    async (_conversationId: string, userId: string, kind: string, _content: string) => ({
      recipientTag: `tag-${userId}`,
      kind,
      payload: 'sealed'
    })
  ),
  postOpaqueMailbox: vi.fn(),
  fetchConversationMetadata: vi.fn()
}))

const updateConversation = vi.fn(async () => {})

vi.mock('@store/conversation', () => ({
  useConversationStore: {
    getState: () => ({
      conversations: state.conversations,
      updateConversation
    })
  }
}))
vi.mock('@store/auth', () => ({
  useAuthStore: { getState: () => ({ user: { id: 'me' } }) }
}))
vi.mock('@lib/mailboxDelivery', () => ({
  buildSealedItemForUser: (...args: Parameters<typeof state.buildSealedItemForUser>) =>
    state.buildSealedItemForUser(...args),
  postOpaqueMailbox: (...args: unknown[]) => state.postOpaqueMailbox(...args)
}))
vi.mock('@lib/conversationAuth', () => ({
  fetchConversationMetadata: (...args: [string]) => state.fetchConversationMetadata(...args)
}))

const {
  flushPendingGroupMetadataSync,
  requestGroupMetadataSync,
  resetGroupMetadataEventsForTests,
  sendGroupMetadataNotice
} = await import('@lib/groupMetadataEvents')

beforeEach(() => {
  resetGroupMetadataEventsForTests()
  state.conversations[0]!.participants = []
  state.buildSealedItemForUser.mockClear()
  state.postOpaqueMailbox.mockReset()
  state.postOpaqueMailbox.mockImplementation(async (_conversationId: string, items: unknown[]) => ({
    written: items.length
  }))
  state.fetchConversationMetadata.mockReset()
  updateConversation.mockClear()
})

describe('sendGroupMetadataNotice', () => {
  it('seals one META trigger to every other member and chunks at 32 items', async () => {
    const peers = Array.from({ length: 33 }, (_, index) => ({ id: `peer-${index}` }))
    state.conversations[0]!.participants = [{ id: 'me' }, { id: 'peer-0' }, ...peers]

    const posted = await sendGroupMetadataNotice('group-1')

    expect(posted).toBe(33)
    expect(state.postOpaqueMailbox).toHaveBeenCalledTimes(2)
    const calls = state.postOpaqueMailbox.mock.calls as Array<
      [string, Array<{ recipientTag: string; kind: string }>]
    >
    expect(calls[0]![1]).toHaveLength(32)
    expect(calls[1]![1]).toHaveLength(1)
    expect(calls.flatMap((call) => call[1]).map((item) => item.recipientTag)).not.toContain(
      'tag-me'
    )
    const content = JSON.parse(String(state.buildSealedItemForUser.mock.calls[0]![3]))
    expect(content).toEqual({ v: 1, metadata: true })
    expect(state.buildSealedItemForUser.mock.calls[0]![2]).toBe('META')
  })

  it('fails before posting when one member cannot be sealed', async () => {
    state.conversations[0]!.participants = [{ id: 'me' }, { id: 'peer-1' }, { id: 'peer-2' }]
    state.buildSealedItemForUser
      .mockResolvedValueOnce({ recipientTag: 'tag-peer-1', kind: 'META', payload: 'sealed' })
      .mockResolvedValueOnce(undefined as never)

    await expect(sendGroupMetadataNotice('group-1')).rejects.toThrow('MAILBOX_NOTICE_INCOMPLETE')
    expect(state.postOpaqueMailbox).not.toHaveBeenCalled()
  })

  it('throws on a partial chunk write', async () => {
    const peers = Array.from({ length: 33 }, (_, index) => ({ id: `peer-${index}` }))
    state.conversations[0]!.participants = [{ id: 'me' }, ...peers]
    state.postOpaqueMailbox
      .mockResolvedValueOnce({ written: 32 })
      .mockResolvedValueOnce({ written: 0 })

    await expect(sendGroupMetadataNotice('group-1')).rejects.toThrow('MAILBOX_PARTIAL_WRITE')
  })
})

describe('metadata sync notices', () => {
  it('fetches the latest metadata and updates the conversation', async () => {
    state.fetchConversationMetadata.mockResolvedValue({ encryptedMetadata: 'latest-blob' })

    expect(await requestGroupMetadataSync('group-1')).toBe(true)
    expect(updateConversation).toHaveBeenCalledWith('group-1', {
      encryptedMetadata: 'latest-blob'
    })

    await flushPendingGroupMetadataSync()
    expect(state.fetchConversationMetadata).toHaveBeenCalledTimes(1)
  })

  it('keeps a failed fetch pending and retries on the next mailbox poll', async () => {
    state.fetchConversationMetadata
      .mockRejectedValueOnce(new Error('OHTTP down'))
      .mockResolvedValueOnce({ encryptedMetadata: 'latest-blob' })

    expect(await requestGroupMetadataSync('group-1')).toBe(false)
    expect(updateConversation).not.toHaveBeenCalled()

    await flushPendingGroupMetadataSync()
    expect(state.fetchConversationMetadata).toHaveBeenCalledTimes(2)
    expect(updateConversation).toHaveBeenCalledWith('group-1', {
      encryptedMetadata: 'latest-blob'
    })
  })
})
