// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { bytesToBase64Url } from '@lib/base64url'

const deliveryTokens: { value: Record<string, string> | undefined } = { value: undefined }
const mailboxTokens: { value: Record<string, string> | undefined } = { value: undefined }
const myDeliveryToken = { value: 'MY_TOKEN' as string | undefined }
const myMailboxToken = { value: undefined as string | undefined }

const postMailboxItems =
  vi.fn<
    (
      items: Array<{ recipientTag: string; kind: string; payload: string }>,
      options?: Record<string, unknown>
    ) => Promise<{ written: number }>
  >()
vi.mock('@lib/groupPseudonyms', () => ({
  getDeliveryTokenMap: () => deliveryTokens.value,
  getGroupMailboxTokenForUser: (_conversationId: string, userId: string) =>
    mailboxTokens.value?.[userId] ?? deliveryTokens.value?.[userId],
  getMyDeliveryToken: () => myDeliveryToken.value,
  getMyGroupMailboxToken: () => myMailboxToken.value ?? myDeliveryToken.value
}))

vi.mock('@lib/mailbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@lib/mailbox')>()
  return {
    ...actual,
    postMailboxItems: (
      ...args: [Parameters<typeof postMailboxItems>[0], Parameters<typeof postMailboxItems>[1]]
    ) => postMailboxItems(...args)
  }
})

const createSealedSenderPayload = vi.fn<
  (input: Record<string, unknown>) => Promise<{ payload: string }>
>(async (input) => ({ payload: `sealed-payload:${String(input.content)}` }))
vi.mock('@lib/sealedSender', () => ({
  createSealedSenderPayload: (input: Record<string, unknown>) => createSealedSenderPayload(input)
}))

const takePrivacyPassSendProofForTag = vi.fn<
  (conversationId: string, tag: string) => Promise<{ proof: string; epoch: number } | undefined>
>(async () => ({ proof: 'P'.repeat(43), epoch: 20473 }))
vi.mock('@lib/privacyPass', () => ({
  takePrivacyPassSendProofForTag: (conversationId: string, tag: string) =>
    takePrivacyPassSendProofForTag(conversationId, tag),
  ensurePrivacyPassSendProofForTag: async () => ({ proof: 'P'.repeat(43), epoch: 20473 })
}))

const {
  MAILBOX_TAG_LABEL,
  decodeMailboxPayload,
  deriveMailboxTag,
  encodeMailboxPayload,
  postGroupKeyEnvelopes
} = await import('@lib/groupMailbox')

const DEVICE_KEY = bytesToBase64Url(new Uint8Array([1, 2, 3]))
const SIGNING_KEY = bytesToBase64Url(new Uint8Array([4, 5, 6]))
const SENDER = { userId: 'me-user', signingSecretKey: new Uint8Array(32).fill(1) }

beforeEach(() => {
  postMailboxItems.mockReset()
  createSealedSenderPayload.mockClear()
  takePrivacyPassSendProofForTag.mockClear()
  deliveryTokens.value = undefined
  mailboxTokens.value = undefined
  myDeliveryToken.value = 'MY_TOKEN'
  myMailboxToken.value = undefined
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
    expect(MAILBOX_TAG_LABEL).toBe('nyx-mailbox-v2')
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
  it('seals each envelope to the recipient tag and posts via the opaque mailbox with a proof', async () => {
    deliveryTokens.value = { userA: 'token-a', userB: 'token-b' }
    postMailboxItems.mockResolvedValue({ written: 2 })

    const delivered = await postGroupKeyEnvelopes(
      'conv-1',
      [
        {
          userId: 'userA',
          key: 'sealed-a',
          targetDeviceKey: DEVICE_KEY,
          senderId: 'pseudo-me',
          senderDeviceKey: DEVICE_KEY,
          senderSigningKeyV2: SIGNING_KEY
        },
        {
          userId: 'userB',
          key: 'sealed-b',
          targetDeviceKey: DEVICE_KEY,
          senderId: 'pseudo-me',
          senderDeviceKey: DEVICE_KEY,
          senderSigningKeyV2: SIGNING_KEY
        }
      ],
      undefined,
      SENDER
    )

    expect([...delivered].sort()).toEqual(['userA', 'userB'])
    expect(createSealedSenderPayload).toHaveBeenCalledTimes(2)
    const firstSeal = createSealedSenderPayload.mock.calls[0]![0] as {
      kind: string
      senderUserId: string
      conversationId: string
      recipientHandle: string
      senderDeviceKey: Uint8Array
    }
    expect(firstSeal.kind).toBe('KEY_ENVELOPE')
    expect(firstSeal.senderUserId).toBe('me-user')
    expect(firstSeal.conversationId).toBe('conv-1')
    expect(firstSeal.recipientHandle).toBe(await deriveMailboxTag('token-a'))
    expect(Array.from(firstSeal.senderDeviceKey)).toEqual([1, 2, 3])

    const myTag = await deriveMailboxTag('MY_TOKEN')
    expect(postMailboxItems).toHaveBeenCalledTimes(1)
    const [items, options] = postMailboxItems.mock.calls[0]!
    expect(items).toHaveLength(2)
    expect(items.map((item) => item.kind)).toEqual(['KEY_ENVELOPE', 'KEY_ENVELOPE'])
    expect(items[0]!.recipientTag).toBe(await deriveMailboxTag('token-a'))
    expect(options).toEqual({ ppProof: 'P'.repeat(43), ppTag: myTag, ppEpoch: 20473 })
    expect(takePrivacyPassSendProofForTag).toHaveBeenCalledWith('conv-1', myTag)
  })

  it('seals to rotated mailbox handles while keeping membership tokens', async () => {
    deliveryTokens.value = { userA: 'token-a', userB: 'token-b' }
    mailboxTokens.value = { userA: 'mail-a' }
    myMailboxToken.value = 'MY_MAIL'
    postMailboxItems.mockResolvedValue({ written: 2 })

    const delivered = await postGroupKeyEnvelopes(
      'conv-1',
      [
        {
          userId: 'userA',
          key: 'sealed-a',
          targetDeviceKey: DEVICE_KEY,
          senderDeviceKey: DEVICE_KEY,
          senderSigningKeyV2: SIGNING_KEY
        },
        {
          userId: 'userB',
          key: 'sealed-b',
          targetDeviceKey: DEVICE_KEY,
          senderDeviceKey: DEVICE_KEY,
          senderSigningKeyV2: SIGNING_KEY
        }
      ],
      undefined,
      SENDER
    )

    expect([...delivered].sort()).toEqual(['userA', 'userB'])
    expect(createSealedSenderPayload.mock.calls[0]![0]).toMatchObject({
      recipientHandle: await deriveMailboxTag('mail-a')
    })
    expect(createSealedSenderPayload.mock.calls[1]![0]).toMatchObject({
      recipientHandle: await deriveMailboxTag('token-b')
    })
    const [, options] = postMailboxItems.mock.calls[0]!
    expect(options).toEqual({
      ppProof: 'P'.repeat(43),
      ppTag: await deriveMailboxTag('MY_MAIL'),
      ppEpoch: 20473
    })
  })

  it('a recipient forced via realtime is not addressed/considered sent', async () => {
    deliveryTokens.value = { userA: 'token-a', userB: 'token-b' }
    postMailboxItems.mockResolvedValue({ written: 1 })

    const delivered = await postGroupKeyEnvelopes(
      'conv-1',
      [
        {
          userId: 'userA',
          key: 'sealed-a',
          targetDeviceKey: DEVICE_KEY,
          senderId: 'pseudo-me',
          senderDeviceKey: DEVICE_KEY,
          senderSigningKeyV2: SIGNING_KEY
        },
        {
          userId: 'userB',
          key: 'sealed-b',
          targetDeviceKey: DEVICE_KEY,
          senderId: 'pseudo-me',
          senderDeviceKey: DEVICE_KEY,
          senderSigningKeyV2: SIGNING_KEY
        }
      ],
      new Set(['userB']),
      SENDER
    )

    expect([...delivered]).toEqual(['userA'])
    const [items] = postMailboxItems.mock.calls[0]!
    expect(items).toHaveLength(1)
    expect(items[0]!.recipientTag).toBe(await deriveMailboxTag('token-a'))
  })

  it('sends nothing without a token map, own token, or sender signing key', async () => {
    expect(
      (await postGroupKeyEnvelopes('conv-1', [{ userId: 'userA', key: 'k' }], undefined, SENDER))
        .size
    ).toBe(0)

    deliveryTokens.value = { userA: 'token-a' }
    myDeliveryToken.value = undefined
    expect(
      (await postGroupKeyEnvelopes('conv-1', [{ userId: 'userA', key: 'k' }], undefined, SENDER))
        .size
    ).toBe(0)

    myDeliveryToken.value = 'MY_TOKEN'
    expect(
      (
        await postGroupKeyEnvelopes('conv-1', [{ userId: 'userA', key: 'k' }], undefined, {
          userId: 'me-user',
          signingSecretKey: new Uint8Array()
        })
      ).size
    ).toBe(0)
    expect(postMailboxItems).not.toHaveBeenCalled()
  })

  it('a partially written batch is treated as FAILED (so fallback runs)', async () => {
    deliveryTokens.value = { userA: 'token-a', userB: 'token-b' }
    postMailboxItems.mockResolvedValue({ written: 1 })

    const delivered = await postGroupKeyEnvelopes(
      'conv-1',
      [
        {
          userId: 'userA',
          key: 'sealed-a',
          targetDeviceKey: DEVICE_KEY,
          senderDeviceKey: DEVICE_KEY,
          senderSigningKeyV2: SIGNING_KEY
        },
        {
          userId: 'userB',
          key: 'sealed-b',
          targetDeviceKey: DEVICE_KEY,
          senderDeviceKey: DEVICE_KEY,
          senderSigningKeyV2: SIGNING_KEY
        }
      ],
      undefined,
      SENDER
    )
    expect(delivered.size).toBe(0)
  })

  it('server errors do not throw into the send path', async () => {
    deliveryTokens.value = { userA: 'token-a' }
    postMailboxItems.mockRejectedValue(new Error('403 PP_PROOF_REJECTED'))

    const delivered = await postGroupKeyEnvelopes(
      'conv-1',
      [
        {
          userId: 'userA',
          key: 'sealed-a',
          targetDeviceKey: DEVICE_KEY,
          senderDeviceKey: DEVICE_KEY,
          senderSigningKeyV2: SIGNING_KEY
        }
      ],
      undefined,
      SENDER
    )
    expect(delivered.size).toBe(0)
  })
})
