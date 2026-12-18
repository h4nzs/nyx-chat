// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest'

const groupToken = { value: 'GROUP_TOKEN' as string | undefined }
const deliveryTokens: { value: Record<string, string> | undefined } = { value: undefined }
const myDeliveryToken = { value: 'MY_TOKEN' as string | undefined }

type ApiCall = [string, { method?: string; body?: string; anonymous?: boolean }]
const apiMock = vi.fn<(...args: ApiCall) => Promise<unknown>>()

vi.mock('@lib/api', () => ({
  api: (...args: unknown[]) =>
    (apiMock as unknown as (...inner: unknown[]) => Promise<unknown>)(...args)
}))
vi.mock('@lib/groupPseudonyms', () => ({
  getMyGroupToken: () => groupToken.value,
  getDeliveryTokenMap: () => deliveryTokens.value,
  getMyDeliveryToken: () => myDeliveryToken.value
}))

const storeReceivedSessionKey = vi.fn<(...args: unknown[]) => Promise<void>>(async () => {})

vi.mock('@utils/crypto', () => ({
  storeReceivedSessionKey: (...args: unknown[]) => storeReceivedSessionKey(...args),
  getMyPqIdentityKeyB64: async () => 'MY_DEVICE_KEY'
}))

vi.mock('@lib/sodiumInitializer', () => ({
  getSodium: async () => ({
    base64_variants: { URLSAFE_NO_PADDING: 0 },
    to_base64: () => 'MY_DEVICE_KEY'
  })
}))

const {
  MAILBOX_TAG_LABEL,
  decodeMailboxPayload,
  deriveMailboxTag,
  encodeMailboxPayload,
  postGroupKeyEnvelopes,
  processGroupMailbox,
  pullGroupMailbox,
  resetGroupMailboxStateForTests,
  startGroupMailboxLoop
} = await import('@lib/groupMailbox')

beforeEach(() => {
  apiMock.mockReset()
  storeReceivedSessionKey.mockClear()
  groupToken.value = 'GROUP_TOKEN'
  deliveryTokens.value = undefined
  myDeliveryToken.value = 'MY_TOKEN'
  resetGroupMailboxStateForTests()
})

describe('deriveMailboxTag', () => {
  it('produces 43 deterministic base64url characters', async () => {
    const a = await deriveMailboxTag('token-a')
    const b = await deriveMailboxTag('token-a')
    const c = await deriveMailboxTag('token-b')

    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it('has no tag without a member token', async () => {
    expect(await deriveMailboxTag(undefined)).toBeUndefined()
    expect(await deriveMailboxTag(null)).toBeUndefined()
  })

  it('uses the same label as the server documentation', () => {
    expect(MAILBOX_TAG_LABEL).toBe('nyx-mailbox-v1')
  })
})

describe('payload base64url', () => {
  it('JSON round-trip and rejects payloads over 8 KB', () => {
    const encoded = encodeMailboxPayload({ k: 'cipher', t: 'dev' })
    expect(encoded).toBeTruthy()
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(decodeMailboxPayload(encoded as string)).toEqual({ k: 'cipher', t: 'dev' })

    const tooBig = encodeMailboxPayload({ k: 'x'.repeat(9 * 1024) })
    expect(tooBig).toBeNull()
    expect(decodeMailboxPayload('%%%')).toBeNull()
    expect(decodeMailboxPayload('')).toBeNull()
  })
})

describe('postGroupKeyEnvelopes', () => {
  it('uses a per-recipient mailbox with tag + device hint', async () => {
    deliveryTokens.value = { userA: 'token-a', userB: 'token-b' }
    apiMock.mockResolvedValue({ written: 2 })

    const delivered = await postGroupKeyEnvelopes('conv-1', [
      {
        userId: 'userA',
        key: 'sealed-a',
        targetDeviceKey: 'dev-a',
        senderId: 'pseudo-me',
        senderDeviceKey: 'my-dev'
      },
      {
        userId: 'userB',
        key: 'sealed-b',
        targetDeviceKey: 'dev-b',
        senderId: 'pseudo-me',
        senderDeviceKey: 'my-dev'
      }
    ])

    expect([...delivered].sort()).toEqual(['userA', 'userB'])
    expect(storeReceivedSessionKey).not.toHaveBeenCalled()

    const [path, options] = apiMock.mock.calls[0]!
    expect(path).toBe('/api/groups/conv-1/mailbox')
    expect(options.method).toBe('POST')
    expect(options.anonymous).toBe(true)

    const body = JSON.parse(options.body as string) as {
      token: string
      items: Array<{ kind: string; tag?: string; payload: string }>
    }
    expect(body.token).toBe('GROUP_TOKEN')
    expect(body.items).toHaveLength(2)
    expect(body.items.map((item) => item.kind)).toEqual(['KEY_ENVELOPE', 'KEY_ENVELOPE'])
    expect(body.items[0]!.tag).toBe(await deriveMailboxTag('token-a'))
    expect(decodeMailboxPayload(body.items[0]!.payload)).toMatchObject({
      k: 'sealed-a',
      t: 'dev-a',
      sp: 'pseudo-me',
      sd: 'my-dev'
    })
  })

  it('a recipient forced via realtime is not addressed/considered sent', async () => {
    deliveryTokens.value = { userA: 'token-a', userB: 'token-b' }
    apiMock.mockResolvedValue({ written: 1 })

    const delivered = await postGroupKeyEnvelopes(
      'conv-1',
      [
        { userId: 'userA', key: 'sealed-a' },
        { userId: 'userB', key: 'sealed-b' }
      ],
      new Set(['userB'])
    )

    expect([...delivered]).toEqual(['userA'])
    const body = JSON.parse(apiMock.mock.calls[0]![1].body as string) as {
      items: Array<{ tag?: string }>
    }
    expect(body.items).toHaveLength(1)
    expect(body.items[0]!.tag).toBe(await deriveMailboxTag('token-a'))
  })

  it('sends nothing without a token map / group token', async () => {
    deliveryTokens.value = undefined
    expect((await postGroupKeyEnvelopes('conv-1', [{ userId: 'userA', key: 'k' }])).size).toBe(0)
    expect(apiMock).not.toHaveBeenCalled()

    deliveryTokens.value = { userA: 'token-a' }
    groupToken.value = undefined
    expect((await postGroupKeyEnvelopes('conv-1', [{ userId: 'userA', key: 'k' }])).size).toBe(0)
    expect(apiMock).not.toHaveBeenCalled()
  })

  it('a partially written batch is treated as FAILED (so fallback runs)', async () => {
    deliveryTokens.value = { userA: 'token-a', userB: 'token-b' }
    apiMock.mockResolvedValue({ written: 1 })

    const delivered = await postGroupKeyEnvelopes('conv-1', [
      { userId: 'userA', key: 'sealed-a' },
      { userId: 'userB', key: 'sealed-b' }
    ])
    expect(delivered.size).toBe(0)
  })

  it('server errors do not throw into the send path', async () => {
    deliveryTokens.value = { userA: 'token-a' }
    apiMock.mockRejectedValue(new Error('403 GROUP_AUTH_REQUIRED'))

    const delivered = await postGroupKeyEnvelopes('conv-1', [{ userId: 'userA', key: 'sealed-a' }])
    expect(delivered.size).toBe(0)
  })
})

describe('processGroupMailbox', () => {
  function envelopePayload(target?: string) {
    return encodeMailboxPayload({
      k: 'sealed-key',
      ...(target ? { t: target } : {}),
      sp: 'sender-pseudonym',
      sd: 'sender-device',
      ss2: 'sender-signing-v2'
    }) as string
  }

  it('ignores an untagged envelope (tag rule is strict)', async () => {
    apiMock.mockResolvedValue({
      epoch: 3,
      items: [
        {
          id: 'item-untagged',
          kind: 'KEY_ENVELOPE',
          payload: envelopePayload('MY_DEVICE_KEY'),
          createdAt: '2026-10-24T00:00:00.000Z'
        }
      ],
      nextCursor: null,
      truncated: false
    })

    expect(await processGroupMailbox('conv-1')).toBe(0)
    expect(storeReceivedSessionKey).not.toHaveBeenCalled()
  })

  it('only processes tagged envelopes addressed to me and forwards them to the store', async () => {
    const myTag = await deriveMailboxTag('MY_TOKEN')
    apiMock.mockResolvedValue({
      epoch: 3,
      items: [
        {
          id: 'item-1',
          kind: 'KEY_ENVELOPE',
          tag: myTag,
          payload: envelopePayload('MY_DEVICE_KEY'),
          createdAt: '2026-10-24T00:00:00.000Z'
        },
        {
          id: 'item-2',
          kind: 'KEY_ENVELOPE',
          tag: 'OTHER_TAG_OTHER_TAG_OTHER_TAG_OTHER_TAG_1',
          payload: envelopePayload(),
          createdAt: '2026-10-24T00:00:01.000Z'
        },
        {
          id: 'item-3',
          kind: 'KEY_ENVELOPE',
          tag: myTag,
          payload: envelopePayload('OTHER_DEVICE'),
          createdAt: '2026-10-24T00:00:02.000Z'
        },
        {
          id: 'item-4',
          kind: 'META',
          tag: myTag,
          payload: envelopePayload(),
          createdAt: '2026-10-24T00:00:03.000Z'
        }
      ],
      nextCursor: '2026-10-24T00:00:03.000Z',
      truncated: false
    })

    const handled = await processGroupMailbox('conv-1')

    expect(handled).toBe(1)
    expect(storeReceivedSessionKey).toHaveBeenCalledTimes(1)
    expect(storeReceivedSessionKey).toHaveBeenCalledWith({
      conversationId: 'conv-1',
      encryptedKey: 'sealed-key',
      type: 'GROUP_KEY',
      senderId: 'sender-pseudonym',
      senderDeviceKey: 'sender-device',
      senderSigningKeyV2: 'sender-signing-v2'
    })

    const [, options] = apiMock.mock.calls[0]!
    expect(JSON.parse(options.body as string)).toEqual({ token: 'GROUP_TOKEN' })
  })

  it("a new era key is accepted even when that era's metadata is absent (key-before-metadata)", async () => {
    apiMock.mockResolvedValue({
      epoch: 3,
      items: [
        {
          id: 'item-key-only',
          kind: 'KEY_ENVELOPE',
          tag: await deriveMailboxTag('MY_TOKEN'),
          payload: encodeMailboxPayload({
            k: 'sealed-era3',
            t: 'MY_DEVICE_KEY',
            sp: 'pseudo-admin',
            sd: 'dev-admin'
          })!,
          createdAt: '2026-11-15T00:00:00.000Z'
        }
      ],
      nextCursor: null,
      truncated: false
    })

    const handled = await processGroupMailbox('conv-1')

    expect(handled).toBe(1)
    expect(storeReceivedSessionKey).toHaveBeenCalledTimes(1)
    expect(storeReceivedSessionKey).toHaveBeenCalledWith({
      conversationId: 'conv-1',
      encryptedKey: 'sealed-era3',
      type: 'GROUP_KEY',
      senderId: 'pseudo-admin',
      senderDeviceKey: 'dev-admin',
      senderSigningKeyV2: undefined
    })
  })

  it('uses the previous page cursor and does not reprocess items', async () => {
    apiMock.mockResolvedValue({
      epoch: 0,
      items: [
        { id: 'item-1', kind: 'COVER', payload: 'e30', createdAt: '2026-10-24T00:00:00.000Z' }
      ],
      nextCursor: 'CURSOR-1',
      truncated: false
    })

    await processGroupMailbox('conv-1')
    await processGroupMailbox('conv-1')

    const secondBody = JSON.parse(apiMock.mock.calls[1]![1].body as string)
    expect(secondBody).toEqual({ token: 'GROUP_TOKEN', cursor: 'CURSOR-1' })
  })

  it('retries a failed key envelope without advancing the cursor past it', async () => {
    const myTag = await deriveMailboxTag('MY_TOKEN')
    apiMock.mockResolvedValue({
      epoch: 3,
      items: [
        {
          id: 'item-a',
          kind: 'KEY_ENVELOPE',
          tag: myTag,
          payload: encodeMailboxPayload({
            k: 'sealed-a',
            t: 'MY_DEVICE_KEY',
            sp: 'sender-a',
            sd: 'dev-a'
          }),
          createdAt: '2026-10-24T00:00:00.000Z'
        },
        {
          id: 'item-b',
          kind: 'KEY_ENVELOPE',
          tag: myTag,
          payload: encodeMailboxPayload({
            k: 'sealed-b',
            t: 'MY_DEVICE_KEY',
            sp: 'sender-b',
            sd: 'dev-b'
          }),
          createdAt: '2026-10-24T00:00:01.000Z'
        }
      ],
      nextCursor: 'CURSOR-AFTER-B',
      truncated: false
    })
    storeReceivedSessionKey
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('vault locked'))
      .mockResolvedValueOnce(undefined)

    expect(await processGroupMailbox('conv-1')).toBe(1)
    expect(JSON.parse(apiMock.mock.calls[0]![1].body as string)).toEqual({ token: 'GROUP_TOKEN' })

    expect(await processGroupMailbox('conv-1')).toBe(1)
    expect(JSON.parse(apiMock.mock.calls[1]![1].body as string)).toEqual({ token: 'GROUP_TOKEN' })
    expect(storeReceivedSessionKey).toHaveBeenCalledTimes(3)
    expect(
      storeReceivedSessionKey.mock.calls.map(
        (call) => (call[0] as { encryptedKey: string }).encryptedKey
      )
    ).toEqual(['sealed-a', 'sealed-b', 'sealed-b'])

    expect(await processGroupMailbox('conv-1')).toBe(0)
    expect(JSON.parse(apiMock.mock.calls[2]![1].body as string)).toEqual({
      token: 'GROUP_TOKEN',
      cursor: 'CURSOR-AFTER-B'
    })
  })

  it('without a group token or member token it does not call the server', async () => {
    groupToken.value = undefined
    myDeliveryToken.value = undefined
    expect(await processGroupMailbox('conv-1')).toBe(0)
    expect(apiMock).not.toHaveBeenCalled()
  })

  it('pull uses the member token when the group token is dead (rotation)', async () => {
    groupToken.value = undefined
    apiMock.mockResolvedValue({ epoch: 2, items: [], nextCursor: null, truncated: false })

    await pullGroupMailbox('conv-1')

    const [, options] = apiMock.mock.calls[0]!
    expect(options.anonymous).toBe(true)
    expect(JSON.parse(options.body as string)).toEqual({ token: 'MY_TOKEN' })
  })

  it('pullGroupMailbox normalizes incomplete pages', async () => {
    apiMock.mockResolvedValue({})
    expect(await pullGroupMailbox('conv-1')).toEqual({
      epoch: 0,
      items: [],
      nextCursor: null,
      truncated: false
    })
  })

  it('an old-era token (403) is not a failure to report', async () => {
    apiMock.mockRejectedValue(Object.assign(new Error('GROUP_AUTH_REQUIRED'), { status: 403 }))
    expect(await processGroupMailbox('conv-1')).toBe(0)

    apiMock.mockRejectedValue(Object.assign(new Error('boom'), { status: 500 }))
    await expect(processGroupMailbox('conv-1')).rejects.toThrow('boom')
  })
})

describe('startGroupMailboxLoop', () => {
  it('processes each group and stops when stop() is called', async () => {
    vi.useFakeTimers()
    try {
      const process = vi.fn<(conversationId: string) => Promise<number>>(async () => 0)
      const stop = startGroupMailboxLoop({
        intervalMs: 5_000,
        listGroups: () => ['conv-1', 'conv-2'],
        process
      })

      await vi.advanceTimersByTimeAsync(1_000)
      expect(process.mock.calls.map((call) => call[0])).toEqual(['conv-1', 'conv-2'])

      stop()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(process).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a failure in one group does not stop the next group', async () => {
    vi.useFakeTimers()
    try {
      const process = vi.fn<(conversationId: string) => Promise<void>>(
        async (conversationId: string) => {
          if (conversationId === 'conv-1') throw new Error('boom')
        }
      )
      const stop = startGroupMailboxLoop({
        intervalMs: 5_000,
        listGroups: () => ['conv-1', 'conv-2'],
        process
      })

      await vi.advanceTimersByTimeAsync(1_000)
      expect(process.mock.calls.map((call) => call[0])).toEqual(['conv-1', 'conv-2'])
      stop()
    } finally {
      vi.useRealTimers()
    }
  })
})
