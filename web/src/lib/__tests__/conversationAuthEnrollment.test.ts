// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  const kv = new Map<string, unknown>()
  return {
    kv,
    api: vi.fn(),
    authFetch: vi.fn(),
    mailboxRequest: vi.fn(),
    deriveConversationToken: vi.fn(async () => 'A'.repeat(43)),
    groupToken: { value: undefined as string | undefined },
    groupMailboxToken: { value: undefined as string | undefined },
    directMailboxToken: { value: undefined as string | undefined },
    conversations: [{ id: 'direct-1', isGroup: false }] as Array<{ id: string; isGroup: boolean }>
  }
})

vi.mock('@lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>()
  return { ...actual, api: mocks.api, authFetch: mocks.authFetch }
})
vi.mock('@lib/groupPseudonyms', () => ({
  deriveConversationToken: mocks.deriveConversationToken,
  getMyDeliveryToken: () => mocks.groupToken.value,
  getMyGroupMailboxToken: () => mocks.groupMailboxToken.value
}))
vi.mock('@lib/directMailbox', () => ({
  getMyDirectMailboxToken: async () => mocks.directMailboxToken.value
}))
const PRIVATE_GRANT = 'P'.repeat(43)
vi.mock('@lib/mailboxGrantSecret', () => ({
  getOrCreateMailboxGrantToken: async () => PRIVATE_GRANT
}))
vi.mock('@lib/mailbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../mailbox')>()
  return { ...actual, mailboxRequest: mocks.mailboxRequest }
})
vi.mock('@store/conversation', () => ({
  useConversationStore: {
    getState: () => ({ conversations: mocks.conversations })
  }
}))
vi.mock('@lib/storage/appKv', () => ({
  getKvStore: async () => ({
    get: async (key: string) => mocks.kv.get(key) ?? null,
    put: async ({ key, value }: { key: string; value: unknown }) => {
      mocks.kv.set(key, value)
    }
  })
}))
vi.mock('@lib/keychainDb', () => ({
  encryptValueAtRest: async (plain: string) => `ENC1:${plain}`,
  decryptValueAtRest: async (sealed: string) =>
    sealed.startsWith('ENC1:') ? sealed.slice(5) : null
}))

const { ApiError } = await import('../api')
const {
  conversationFetch,
  fetchConversationMetadata,
  rememberConversationEpochs,
  renewMembershipGrant,
  resetConversationAuthForTests
} = await import('../conversationAuth')

beforeEach(() => {
  mocks.kv.clear()
  mocks.api.mockReset()
  mocks.authFetch.mockReset()
  mocks.mailboxRequest.mockReset()
  mocks.mailboxRequest.mockResolvedValue({
    expiresAt: new Date(Date.now() + 86400000).toISOString()
  })
  mocks.deriveConversationToken.mockClear()
  mocks.groupToken.value = undefined
  mocks.groupMailboxToken.value = undefined
  mocks.directMailboxToken.value = undefined
  mocks.conversations = [{ id: 'direct-1', isGroup: false }]
  resetConversationAuthForTests()
})

describe('conversation credential', () => {
  it('derives and enrolls a 1:1 token once, then sends token-only requests', async () => {
    mocks.authFetch.mockResolvedValue({ tokenEpoch: 2 })
    mocks.api.mockResolvedValue({ items: [] })

    await conversationFetch('direct-1', '/api/messages/direct-1')
    await conversationFetch('direct-1', '/api/messages/direct-1')

    expect(mocks.deriveConversationToken).toHaveBeenCalledTimes(1)
    expect(mocks.authFetch).toHaveBeenCalledTimes(1)
    expect(mocks.authFetch.mock.calls[0]![0]).toBe('/api/conversations/direct-1/membership-token')
    expect(mocks.authFetch.mock.calls[0]![1]).toMatchObject({ method: 'POST' })
    expect(mocks.api).toHaveBeenCalledTimes(2)

    const options = mocks.api.mock.calls[0]![1] as {
      anonymous?: boolean
      headers?: Record<string, string>
    }
    expect(options.anonymous).toBe(true)
    expect(options.headers?.['X-Nyx-Conversation-Token']).toBe('A'.repeat(43))
    expect(options.headers?.['X-Nyx-Token-Epoch']).toBe('2')
    expect(options.headers?.['X-Nyx-Token-Proof']).toMatch(/^[A-Za-z0-9_-]+$/)
    expect([...mocks.kv.keys()].some((key) => key.includes('direct-1'))).toBe(true)
  })

  it('re-enrolls once when the row no longer knows a 1:1 token', async () => {
    mocks.authFetch
      .mockResolvedValueOnce({ tokenEpoch: 1 })
      .mockResolvedValueOnce({ tokenEpoch: 4 })
    mocks.api
      .mockRejectedValueOnce(new ApiError(401, 'TOKEN_AUTH_REQUIRED: unknown'))
      .mockResolvedValueOnce({ ok: true })

    const result = await conversationFetch('direct-1', '/api/messages/direct-1')

    expect(result).toEqual({ ok: true })
    expect(mocks.authFetch).toHaveBeenCalledTimes(2)
    expect(mocks.authFetch.mock.calls[1]![0]).toBe('/api/conversations/direct-1/membership-token')
    expect(mocks.authFetch.mock.calls[1]![1]).toMatchObject({ method: 'POST' })
    const retryHeaders = mocks.api.mock.calls[1]![1] as { headers?: Record<string, string> }
    expect(retryHeaders.headers?.['X-Nyx-Token-Epoch']).toBe('4')
  })

  it('re-enrolls once when a 1:1 membership token expired', async () => {
    mocks.authFetch
      .mockResolvedValueOnce({ tokenEpoch: 1 })
      .mockResolvedValueOnce({ tokenEpoch: 4 })
    mocks.api
      .mockRejectedValueOnce(new ApiError(403, 'TOKEN_EXPIRED: this membership token has expired.'))
      .mockResolvedValueOnce({ ok: true })

    const result = await conversationFetch('direct-1', '/api/messages/direct-1')

    expect(result).toEqual({ ok: true })
    expect(mocks.api).toHaveBeenCalledTimes(2)
    expect(mocks.authFetch.mock.calls[1]![0]).toBe('/api/conversations/direct-1/membership-token')
    expect(mocks.authFetch.mock.calls[1]![1]).toMatchObject({ method: 'POST' })
    const retryHeaders = mocks.api.mock.calls[1]![1] as { headers?: Record<string, string> }
    expect(retryHeaders.headers?.['X-Nyx-Token-Epoch']).toBe('4')
  })

  it('refreshes a stale epoch and retries exactly once', async () => {
    mocks.authFetch
      .mockResolvedValueOnce({ tokenEpoch: 1 })
      .mockResolvedValueOnce({ tokenEpoch: 5 })
    mocks.api
      .mockRejectedValueOnce(new ApiError(403, 'TOKEN_EPOCH_STALE: rotated'))
      .mockResolvedValueOnce({ ok: true })

    const result = await conversationFetch('direct-1', '/api/messages/direct-1')

    expect(result).toEqual({ ok: true })
    expect(mocks.api).toHaveBeenCalledTimes(2)
    const retryHeaders = mocks.api.mock.calls[1]![1] as { headers?: Record<string, string> }
    expect(retryHeaders.headers?.['X-Nyx-Token-Epoch']).toBe('5')
    expect(mocks.authFetch.mock.calls[1]![1]).toBeUndefined()
  })

  it('uses the epoch cached by anonymous group sync and proves the token once', async () => {
    mocks.conversations = [{ id: 'group-1', isGroup: true }]
    mocks.groupToken.value = 'G'.repeat(43)
    await rememberConversationEpochs([{ conversationId: 'group-1', epoch: 7 }])
    mocks.authFetch.mockResolvedValue({ tokenEpoch: 7 })
    mocks.api.mockResolvedValue({ ok: true })

    await conversationFetch('group-1', '/api/messages/group-1')
    await conversationFetch('group-1', '/api/messages/group-1')

    expect(mocks.authFetch).toHaveBeenCalledTimes(1)
    expect(mocks.authFetch.mock.calls[0]![0]).toBe('/api/conversations/group-1/membership-token')
    const { deriveMailboxTagSeed } = await import('../mailbox')
    expect(mocks.authFetch.mock.calls[0]![1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({
        token: 'G'.repeat(43),
        mailboxGrantToken: PRIVATE_GRANT,
        mailboxTagToken: await deriveMailboxTagSeed('G'.repeat(43))
      })
    })
    const options = mocks.api.mock.calls[0]![1] as { headers?: Record<string, string> }
    expect(options.headers?.['X-Nyx-Conversation-Token']).toBe('G'.repeat(43))
    expect(options.headers?.['X-Nyx-Token-Epoch']).toBe('7')
    const sealed = String(mocks.kv.get('nyx_conversation_token_v1:group-1'))
    expect(sealed).toContain('"epoch":7')
    expect(sealed).not.toContain('G'.repeat(43))
  })

  it('metadata refresh fails closed without a group token and never falls back to JWT', async () => {
    mocks.conversations = [{ id: 'group-1', isGroup: true }]

    await expect(fetchConversationMetadata('group-1')).rejects.toThrow(
      /CONVERSATION_TOKEN_UNAVAILABLE/
    )
    expect(mocks.authFetch).not.toHaveBeenCalled()
    expect(mocks.api).not.toHaveBeenCalled()
  })

  it('renews a mailbox grant anonymously with only the opaque grant token', async () => {
    mocks.conversations = [{ id: 'group-1', isGroup: true }]
    mocks.groupToken.value = 'G'.repeat(43)

    expect(await renewMembershipGrant('group-1')).toBe(true)
    expect(mocks.mailboxRequest).toHaveBeenCalledWith('/api/mailbox/grant', {
      grantToken: PRIVATE_GRANT
    })
    expect(mocks.authFetch).not.toHaveBeenCalled()
  })

  it('falls back to authenticated enrollment only when the grant row was revoked', async () => {
    mocks.conversations = [{ id: 'group-1', isGroup: true }]
    mocks.groupToken.value = 'G'.repeat(43)
    const { MailboxApiError } = await import('../mailbox')
    mocks.mailboxRequest.mockRejectedValueOnce(new MailboxApiError(404, 'TOKEN_UNKNOWN'))
    mocks.authFetch.mockResolvedValue({ tokenEpoch: 3 })

    expect(await renewMembershipGrant('group-1')).toBe(true)
    const { deriveMailboxTagSeed } = await import('../mailbox')
    expect(mocks.authFetch).toHaveBeenCalledWith('/api/conversations/group-1/membership-token', {
      method: 'POST',
      body: JSON.stringify({
        token: 'G'.repeat(43),
        mailboxGrantToken: PRIVATE_GRANT,
        mailboxTagToken: await deriveMailboxTagSeed('G'.repeat(43))
      })
    })
  })

  it('renews a rotated group mailbox grant while keeping the membership token', async () => {
    mocks.conversations = [{ id: 'group-1', isGroup: true }]
    mocks.groupToken.value = 'G'.repeat(43)
    mocks.groupMailboxToken.value = 'M'.repeat(43)
    const { MailboxApiError } = await import('../mailbox')
    mocks.mailboxRequest.mockRejectedValueOnce(new MailboxApiError(404, 'TOKEN_UNKNOWN'))
    mocks.authFetch.mockResolvedValue({ tokenEpoch: 3 })
    const { deriveMailboxTagSeed } = await import('../mailbox')

    expect(await renewMembershipGrant('group-1')).toBe(true)
    expect(mocks.mailboxRequest).toHaveBeenCalledWith('/api/mailbox/grant', {
      grantToken: PRIVATE_GRANT
    })
    expect(mocks.authFetch).toHaveBeenCalledWith('/api/conversations/group-1/membership-token', {
      method: 'POST',
      body: JSON.stringify({
        token: 'G'.repeat(43),
        mailboxGrantToken: PRIVATE_GRANT,
        mailboxTagToken: await deriveMailboxTagSeed('M'.repeat(43))
      })
    })
  })

  it('re-enrolls the direct handle with the current tag seed on a forced renewal', async () => {
    mocks.conversations = [{ id: 'direct-1', isGroup: false }]
    mocks.directMailboxToken.value = 'D'.repeat(43)
    mocks.authFetch.mockResolvedValue({ tokenEpoch: 3 })
    const { deriveMailboxTagSeed } = await import('../mailbox')

    expect(await renewMembershipGrant('direct-1', { forceReenroll: true })).toBe(true)
    expect(mocks.mailboxRequest).not.toHaveBeenCalled()
    expect(mocks.authFetch).toHaveBeenCalledWith('/api/conversations/direct-1/membership-token', {
      method: 'POST',
      body: JSON.stringify({
        token: 'A'.repeat(43),
        mailboxGrantToken: PRIVATE_GRANT,
        mailboxTagToken: await deriveMailboxTagSeed('D'.repeat(43))
      })
    })
  })

  it('does not retry a proof failure', async () => {
    mocks.authFetch.mockResolvedValue({ tokenEpoch: 1 })
    mocks.api.mockRejectedValue(new ApiError(400, 'TOKEN_PROOF_INVALID: no'))

    await expect(conversationFetch('direct-1', '/api/messages/direct-1')).rejects.toThrow(
      /TOKEN_PROOF_INVALID/
    )
    expect(mocks.api).toHaveBeenCalledTimes(1)
  })
})
