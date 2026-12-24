// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  conversations: [
    {
      id: 'group-1',
      isGroup: true,
      decryptedMetadata: {
        v: 3,
        deliveryTokenMap: {
          me: 'M'.repeat(43),
          peer: 'D'.repeat(43),
          blocked: 'B'.repeat(43)
        }
      },
      participants: [{ id: 'me' }, { id: 'peer' }, { id: 'blocked' }]
    }
  ],
  overrides: new Map<string, string>(),
  authFetch: vi.fn(),
  buildSealedItemForUser: vi.fn(
    async (_conversationId: string, userId: string, kind: string, _content: string) => ({
      recipientTag: `tag-${userId}`,
      kind,
      payload: 'sealed'
    })
  ),
  postOpaqueMailbox: vi.fn()
}))

vi.mock('@store/auth', () => ({
  useAuthStore: { getState: () => ({ user: { id: 'me' } }) }
}))
vi.mock('@store/conversation', () => ({
  useConversationStore: { getState: () => ({ conversations: state.conversations }) }
}))
vi.mock('@lib/groupPseudonyms', () => ({
  getMyDeliveryToken: () => 'M'.repeat(43),
  getGroupMailboxTokenOverride: (conversationId: string, userId: string) =>
    state.overrides.get(`${conversationId}|${userId}`),
  setGroupMailboxTokenOverride: async (
    conversationId: string,
    userId: string,
    token: string | null
  ) => {
    const key = `${conversationId}|${userId}`
    if (token) state.overrides.set(key, token)
    else state.overrides.delete(key)
  }
}))
vi.mock('@lib/mailbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@lib/mailbox')>()
  return {
    ...actual,
    deriveMailboxTagSeed: async (token: string) => `grant:${token}`
  }
})
vi.mock('@lib/mailboxDelivery', () => ({
  buildSealedItemForUser: (...args: Parameters<typeof state.buildSealedItemForUser>) =>
    state.buildSealedItemForUser(...args),
  postOpaqueMailbox: (...args: unknown[]) => state.postOpaqueMailbox(...args)
}))
vi.mock('@lib/api', () => ({
  authFetch: (...args: unknown[]) => state.authFetch(...args),
  api: vi.fn()
}))
const PRIVATE_GRANT = 'P'.repeat(43)
vi.mock('@lib/mailboxGrantSecret', () => ({
  getOrCreateMailboxGrantToken: async () => PRIVATE_GRANT
}))

const {
  requestGroupMailboxHandles,
  requestGroupMailboxHandlesIfNeeded,
  resetGroupMailboxRotationForTests,
  rotateMyGroupMailboxToken,
  selectGroupRotationTargets,
  sendOwnMailboxHandleToAddedMembers,
  sendOwnMailboxHandleToMember
} = await import('@lib/groupMailboxRotation')
const { deriveMailboxTagSeed } = await import('@lib/mailbox')

beforeEach(() => {
  resetGroupMailboxRotationForTests()
  state.overrides.clear()
  state.authFetch.mockReset()
  state.authFetch.mockResolvedValue({})
  state.buildSealedItemForUser.mockClear()
  state.postOpaqueMailbox.mockReset()
  state.postOpaqueMailbox.mockImplementation(async (_conversationId: string, items: unknown[]) => ({
    written: items.length
  }))
  state.conversations[0]!.participants = [{ id: 'me' }, { id: 'peer' }, { id: 'blocked' }]
})

describe('selectGroupRotationTargets', () => {
  it('excludes me, the blocked user and duplicates', () => {
    expect(
      selectGroupRotationTargets(['me', 'peer', 'blocked', 'peer', ''], 'me', 'blocked')
    ).toEqual(['peer'])
  })

  it('includes the former blocked user on unblock', () => {
    expect(selectGroupRotationTargets(['me', 'peer', 'blocked'], 'me')).toEqual(['peer', 'blocked'])
  })

  it('excludes a set of currently blocked users', () => {
    expect(
      selectGroupRotationTargets(['me', 'peer', 'bob', 'carol'], 'me', ['bob', 'carol'])
    ).toEqual(['peer'])
  })
})

describe('rotateMyGroupMailboxToken', () => {
  it('rotates my handle, updates the grant hash and seals it to every other member except the blocked one', async () => {
    state.postOpaqueMailbox.mockResolvedValue({ written: 1 })
    const token = await rotateMyGroupMailboxToken('group-1', 'blocked')
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(state.overrides.get('group-1|me')).toBe(token)
    expect(
      (state.conversations[0]!.decryptedMetadata as { deliveryTokenMap?: Record<string, string> })
        .deliveryTokenMap
    ).toEqual({ me: 'M'.repeat(43), peer: 'D'.repeat(43), blocked: 'B'.repeat(43) })
    expect(state.authFetch).toHaveBeenCalledWith('/api/conversations/group-1/membership-token', {
      method: 'POST',
      body: JSON.stringify({
        token: 'M'.repeat(43),
        mailboxGrantToken: PRIVATE_GRANT,
        mailboxTagToken: await deriveMailboxTagSeed(token!)
      })
    })
    expect(state.buildSealedItemForUser).toHaveBeenCalledTimes(1)
    expect(state.buildSealedItemForUser.mock.calls[0]![1]).toBe('peer')
    const content = JSON.parse(String(state.buildSealedItemForUser.mock.calls[0]![3]))
    expect(content).toEqual({ v: 1, mailboxHandle: { token } })
    expect(state.postOpaqueMailbox).toHaveBeenCalledWith('group-1', [
      { recipientTag: 'tag-peer', kind: 'COVER', payload: 'sealed' }
    ])
  })

  it('chunks control handoff to every member at the 32-item post limit', async () => {
    const peers = Array.from({ length: 40 }, (_, index) => `peer-${index}`)
    state.conversations[0]!.participants = [{ id: 'me' }, ...peers.map((id) => ({ id }))]

    const token = await rotateMyGroupMailboxToken('group-1')

    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(state.postOpaqueMailbox).toHaveBeenCalledTimes(2)
    const calls = state.postOpaqueMailbox.mock.calls as Array<[string, unknown[]]>
    expect(calls[0]![1]).toHaveLength(32)
    expect(calls[1]![1]).toHaveLength(8)
  })

  it('covers a 500-member group (499 targets) with 16 posts', async () => {
    const peers = Array.from({ length: 499 }, (_, index) => `member-${index}`)
    state.conversations[0]!.participants = [{ id: 'me' }, ...peers.map((id) => ({ id }))]

    await rotateMyGroupMailboxToken('group-1')

    expect(state.postOpaqueMailbox).toHaveBeenCalledTimes(16)
    const calls = state.postOpaqueMailbox.mock.calls as Array<[string, unknown[]]>
    expect(calls.reduce((sum, call) => sum + call[1].length, 0)).toBe(499)
    expect(calls[0]![1]).toHaveLength(32)
    expect(calls[15]![1]).toHaveLength(19)
  })

  it('reverses already-delivered chunks when a later control chunk fails', async () => {
    const peers = Array.from({ length: 40 }, (_, index) => `peer-${index}`)
    state.conversations[0]!.participants = [{ id: 'me' }, ...peers.map((id) => ({ id }))]
    state.postOpaqueMailbox
      .mockResolvedValueOnce({ written: 32 })
      .mockResolvedValueOnce({ written: 0 })
      .mockImplementationOnce(async (_conversationId: string, items: unknown[]) => ({
        written: items.length
      }))

    await expect(rotateMyGroupMailboxToken('group-1')).rejects.toThrow('MAILBOX_PARTIAL_WRITE')

    expect(state.overrides.has('group-1|me')).toBe(false)
    expect(state.authFetch).toHaveBeenLastCalledWith(
      '/api/conversations/group-1/membership-token',
      {
        method: 'POST',
        body: JSON.stringify({
          token: 'M'.repeat(43),
          mailboxGrantToken: PRIVATE_GRANT,
          mailboxTagToken: await deriveMailboxTagSeed('M'.repeat(43))
        })
      }
    )
    expect(state.postOpaqueMailbox).toHaveBeenCalledTimes(4)
    const rollbackCalls = state.postOpaqueMailbox.mock.calls.slice(2) as Array<[string, unknown[]]>
    expect(rollbackCalls.map((call) => call[1].length)).toEqual([32, 8])
    expect(state.buildSealedItemForUser).toHaveBeenCalledTimes(40 + 40)
    const rollbackContent = JSON.parse(String(state.buildSealedItemForUser.mock.calls[40]![3]))
    expect(rollbackContent).toEqual({ v: 1, mailboxHandle: { token: null } })
  })

  it('requests current handles from every member and replies with my override', async () => {
    state.overrides.set('group-1|me', 'R'.repeat(43))
    expect(await requestGroupMailboxHandles('group-1')).toBe(2)
    const requestCalls = state.buildSealedItemForUser.mock.calls
    expect(requestCalls.map((call) => call[1])).toEqual(['peer', 'blocked'])
    expect(JSON.parse(String(requestCalls[0]![3]))).toEqual({ v: 1, requestHandles: true })

    state.buildSealedItemForUser.mockClear()
    state.postOpaqueMailbox.mockClear()
    expect(await sendOwnMailboxHandleToMember('group-1', 'blocked')).toBe(true)
    expect(state.buildSealedItemForUser).toHaveBeenCalledTimes(1)
    expect(state.buildSealedItemForUser.mock.calls[0]![1]).toBe('blocked')
    expect(JSON.parse(String(state.buildSealedItemForUser.mock.calls[0]![3]))).toEqual({
      v: 1,
      mailboxHandle: { token: 'R'.repeat(43) }
    })
  })

  it('sends the handle request once per roster while the member is offline', async () => {
    expect(await requestGroupMailboxHandlesIfNeeded('group-1')).toBe(2)
    expect(await requestGroupMailboxHandlesIfNeeded('group-1')).toBe(0)
    state.conversations[0]!.participants = [{ id: 'me' }, { id: 'peer' }, { id: 'newbie' }]
    expect(await requestGroupMailboxHandlesIfNeeded('group-1')).toBe(2)
  })

  it('sends my rotated handle to a newly added member', async () => {
    state.conversations[0]!.participants = [{ id: 'me' }, { id: 'peer' }, { id: 'newbie' }]
    state.overrides.set('group-1|me', 'R'.repeat(43))

    expect(await sendOwnMailboxHandleToAddedMembers('group-1', ['newbie'])).toBe(1)
    expect(state.buildSealedItemForUser).toHaveBeenCalledTimes(1)
    expect(state.buildSealedItemForUser.mock.calls[0]![1]).toBe('newbie')
    expect(JSON.parse(String(state.buildSealedItemForUser.mock.calls[0]![3]))).toEqual({
      v: 1,
      mailboxHandle: { token: 'R'.repeat(43) }
    })
  })

  it('fails before changing the handle when one member cannot be sealed', async () => {
    state.conversations[0]!.participants = [{ id: 'me' }, { id: 'peer' }, { id: 'no-key' }]
    state.buildSealedItemForUser.mockImplementationOnce(async (_conversationId, userId, kind) => ({
      recipientTag: `tag-${userId}`,
      kind,
      payload: 'sealed'
    }))
    state.buildSealedItemForUser.mockResolvedValueOnce(undefined as never)

    await expect(rotateMyGroupMailboxToken('group-1')).rejects.toThrow(
      'MAILBOX_HANDLE_TARGET_UNAVAILABLE'
    )
    expect(state.authFetch).not.toHaveBeenCalled()
    expect(state.postOpaqueMailbox).not.toHaveBeenCalled()
    expect(state.overrides.has('group-1|me')).toBe(false)
  })

  it('rolls back the handle and grant when the sealed handoff cannot be posted', async () => {
    state.postOpaqueMailbox.mockRejectedValue(new Error('network'))
    await expect(rotateMyGroupMailboxToken('group-1', 'blocked')).rejects.toThrow('network')
    expect(state.overrides.has('group-1|me')).toBe(false)
    expect(state.authFetch).toHaveBeenLastCalledWith(
      '/api/conversations/group-1/membership-token',
      {
        method: 'POST',
        body: JSON.stringify({
          token: 'M'.repeat(43),
          mailboxGrantToken: PRIVATE_GRANT,
          mailboxTagToken: await deriveMailboxTagSeed('M'.repeat(43))
        })
      }
    )
  })
})
