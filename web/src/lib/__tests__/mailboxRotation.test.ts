// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest'

const conversations = {
  value: [
    { id: 'direct-1', isGroup: false, participants: [{ userId: 'peer' }, { userId: 'me' }] },
    { id: 'direct-2', isGroup: false, participants: [{ userId: 'other' }] },
    { id: 'group-1', isGroup: true, participants: [{ userId: 'peer' }, { userId: 'me' }] },
    { id: 'group-2', isGroup: true, participants: [{ userId: 'other' }] }
  ]
}

vi.mock('@store/conversation', () => ({
  useConversationStore: { getState: () => ({ conversations: conversations.value }) }
}))

const rotateMyDirectMailboxToken = vi.fn(async (_conversationId: string) => 'rotated')
const clearMyDirectMailboxTokenOverride = vi.fn(async (_conversationId: string) => {})
vi.mock('../directMailbox', () => ({
  rotateMyDirectMailboxToken: (conversationId: string) =>
    rotateMyDirectMailboxToken(conversationId),
  clearMyDirectMailboxTokenOverride: (conversationId: string) =>
    clearMyDirectMailboxTokenOverride(conversationId)
}))

const rotateMyGroupMailboxToken = vi.fn(
  async (_conversationId: string, _excludeUserId?: string) => 'rotated'
)
const clearMyGroupMailboxToken = vi.fn(async (_conversationId: string) => {})
vi.mock('../groupMailboxRotation', () => ({
  rotateMyGroupMailboxToken: (conversationId: string, excludeUserId?: string) =>
    rotateMyGroupMailboxToken(conversationId, excludeUserId),
  clearMyGroupMailboxToken: (conversationId: string) => clearMyGroupMailboxToken(conversationId)
}))

const { rotateOwnMailboxHandlesForBlockedUser, clearOwnMailboxHandlesForUnblockedUser } =
  await import('../mailboxRotation')

beforeEach(() => {
  rotateMyDirectMailboxToken.mockClear()
  clearMyDirectMailboxTokenOverride.mockClear()
  rotateMyGroupMailboxToken.mockClear()
  clearMyGroupMailboxToken.mockClear()
})

describe('block handle rotation', () => {
  it('rotates direct and group chats that contain the blocked user', async () => {
    await rotateOwnMailboxHandlesForBlockedUser('peer')
    expect(rotateMyDirectMailboxToken).toHaveBeenCalledTimes(1)
    expect(rotateMyDirectMailboxToken).toHaveBeenCalledWith('direct-1')
    expect(rotateMyGroupMailboxToken).toHaveBeenCalledTimes(1)
    expect(rotateMyGroupMailboxToken).toHaveBeenCalledWith('group-1', 'peer')
  })

  it('clears direct and group rotation overrides on unblock', async () => {
    await clearOwnMailboxHandlesForUnblockedUser('peer')
    expect(clearMyDirectMailboxTokenOverride).toHaveBeenCalledTimes(1)
    expect(clearMyDirectMailboxTokenOverride).toHaveBeenCalledWith('direct-1')
    expect(clearMyGroupMailboxToken).toHaveBeenCalledTimes(1)
    expect(clearMyGroupMailboxToken).toHaveBeenCalledWith('group-1')
  })

  it('returns failed group conversations instead of hiding rotation errors', async () => {
    rotateMyGroupMailboxToken.mockRejectedValueOnce(new Error('MAILBOX_HANDLE_TARGET_UNAVAILABLE'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const failed = await rotateOwnMailboxHandlesForBlockedUser('peer')
      expect(failed).toEqual(['group-1'])
      expect(rotateMyDirectMailboxToken).toHaveBeenCalledWith('direct-1')
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('does nothing when no chat matches', async () => {
    await rotateOwnMailboxHandlesForBlockedUser('nobody')
    expect(rotateMyDirectMailboxToken).not.toHaveBeenCalled()
    expect(rotateMyGroupMailboxToken).not.toHaveBeenCalled()
  })
})
