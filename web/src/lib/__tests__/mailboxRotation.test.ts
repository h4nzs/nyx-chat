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

const rotateMyDirectMailboxToken = vi.fn(
  async (_conversationId: string, _notifyUserId?: string) => 'rotated'
)
vi.mock('../directMailbox', () => ({
  rotateMyDirectMailboxToken: (conversationId: string, notifyUserId?: string) =>
    notifyUserId
      ? rotateMyDirectMailboxToken(conversationId, notifyUserId)
      : rotateMyDirectMailboxToken(conversationId)
}))

const rotateMyGroupMailboxToken = vi.fn(
  async (_conversationId: string, _excludeUserId?: string) => 'rotated'
)
vi.mock('../groupMailboxRotation', () => ({
  rotateMyGroupMailboxToken: (conversationId: string, excludeUserId?: string) =>
    excludeUserId
      ? rotateMyGroupMailboxToken(conversationId, excludeUserId)
      : rotateMyGroupMailboxToken(conversationId)
}))

const { rotateOwnMailboxHandlesForBlockedUser, clearOwnMailboxHandlesForUnblockedUser } =
  await import('../mailboxRotation')

beforeEach(() => {
  rotateMyDirectMailboxToken.mockClear()
  rotateMyGroupMailboxToken.mockClear()
})

describe('block handle rotation', () => {
  it('rotates direct and group chats that contain the blocked user', async () => {
    await rotateOwnMailboxHandlesForBlockedUser('peer')
    expect(rotateMyDirectMailboxToken).toHaveBeenCalledTimes(1)
    expect(rotateMyDirectMailboxToken).toHaveBeenCalledWith('direct-1')
    expect(rotateMyGroupMailboxToken).toHaveBeenCalledTimes(1)
    expect(rotateMyGroupMailboxToken).toHaveBeenCalledWith('group-1', 'peer')
  })

  it('rotates to a fresh handle on unblock and notifies the direct peer', async () => {
    await clearOwnMailboxHandlesForUnblockedUser('peer')
    expect(rotateMyDirectMailboxToken).toHaveBeenCalledTimes(1)
    expect(rotateMyDirectMailboxToken).toHaveBeenCalledWith('direct-1', 'peer')
    expect(rotateMyGroupMailboxToken).toHaveBeenCalledTimes(1)
    expect(rotateMyGroupMailboxToken).toHaveBeenCalledWith('group-1')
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
