// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest'

const fetchMock = vi.fn<typeof fetch>()
const ohttpMock =
  vi.fn<
    (
      path: string,
      init?: Record<string, unknown>
    ) => Promise<{ status: number; headers: [string, string][]; body: Uint8Array }>
  >()
const ohttpState = { enabled: true, available: true }

vi.mock('@lib/api', () => ({ getApiBaseUrl: () => 'https://api.test' }))
vi.mock('@lib/ohttpClient', () => ({
  ohttpEnabled: () => ohttpState.enabled,
  ohttpServerAvailable: async () => {
    if (!ohttpState.available) throw new Error('OHTTP config: HTTP 503')
    return true
  },
  ohttpFetch: (...args: [string, Record<string, unknown>?]) => ohttpMock(...args)
}))
vi.mock('@lib/clientVersion', () => ({
  CLIENT_VERSION_HEADER: 'x-nyx-client-version',
  CLIENT_VERSION_VALUE: '9.9.9'
}))

const { MAILBOX_TAG_LABEL, MailboxApiError, deriveMailboxTag, postMailboxItems, pullMailboxItems } =
  await import('@lib/mailbox')

const TAG = 'A'.repeat(43)
const CRED = 'C'.repeat(43)
const GRANT = 'G'.repeat(43)
const OTHER_TAG = 'B'.repeat(43)
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
const jsonResponse = (value: unknown, status = 200) =>
  ({
    status,
    arrayBuffer: async () => encode(value).buffer
  }) as Response

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  ohttpMock.mockReset()
  ohttpState.enabled = true
  ohttpState.available = true
})

describe('deriveMailboxTag', () => {
  it('is a deterministic 43-char base64url HMAC tag', async () => {
    expect(MAILBOX_TAG_LABEL).toBe('nyx-mailbox-v2')
    const a = await deriveMailboxTag('token-a')
    const b = await deriveMailboxTag('token-a')
    const c = await deriveMailboxTag('token-b')
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(await deriveMailboxTag(undefined)).toBeUndefined()
    expect(await deriveMailboxTag(null)).toBeUndefined()
  })
})

describe('postMailboxItems', () => {
  it('uses OHTTP withToken:false and sends only opaque mailbox fields', async () => {
    ohttpMock.mockResolvedValue({
      status: 201,
      headers: [['content-type', 'application/json']],
      body: encode({ written: 2 })
    })

    const result = await postMailboxItems(
      [
        { recipientTag: TAG, kind: 'MESSAGE', payload: 'payload-a' },
        { recipientTag: OTHER_TAG, kind: 'KEY_ENVELOPE', payload: 'payload-b' }
      ],
      {
        ppProof: 'P'.repeat(43),
        ppTag: TAG,
        ppEpoch: 20473,
        idempotencyKey: 'idempotency-key-123'
      }
    )

    expect(result).toEqual({ written: 2 })
    expect(fetchMock).not.toHaveBeenCalled()
    const [path, init] = ohttpMock.mock.calls[0]!
    expect(path).toBe('/api/mailbox/post')
    expect(init?.method).toBe('POST')
    expect(init?.withToken).toBe(false)
    const body = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array))
    expect(body).toEqual({
      items: [
        { recipientTag: TAG, kind: 'MESSAGE', payload: 'payload-a' },
        { recipientTag: OTHER_TAG, kind: 'KEY_ENVELOPE', payload: 'payload-b' }
      ],
      ppProof: 'P'.repeat(43),
      ppTag: TAG,
      ppEpoch: 20473,
      idempotencyKey: 'idempotency-key-123'
    })
    expect(JSON.stringify(body)).not.toContain('conversationId')
    expect(JSON.stringify(body)).not.toContain('userId')
  })

  it('sends the silent hint for a whisper post', async () => {
    ohttpMock.mockResolvedValue({
      status: 201,
      headers: [['content-type', 'application/json']],
      body: encode({ written: 1 })
    })
    await postMailboxItems([{ recipientTag: TAG, kind: 'MESSAGE', payload: 'x' }], {
      ppProof: 'P'.repeat(43),
      silent: true
    })
    const [, init] = ohttpMock.mock.calls[0]!
    const body = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array))
    expect(body.silent).toBe(true)
  })

  it('fails closed when OHTTP config is unavailable and does not retry directly', async () => {
    ohttpState.available = false
    await expect(
      postMailboxItems([{ recipientTag: TAG, kind: 'MESSAGE', payload: 'x' }], {
        ppProof: 'P'.repeat(43)
      })
    ).rejects.toThrow('OHTTP config: HTTP 503')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(ohttpMock).not.toHaveBeenCalled()
  })

  it('when OHTTP is disabled uses direct anonymous fetch without credentials', async () => {
    ohttpState.enabled = false
    fetchMock.mockResolvedValueOnce(jsonResponse({ written: 1 }, 201))
    await postMailboxItems([{ recipientTag: TAG, kind: 'MESSAGE', payload: 'x' }], {
      ppProof: 'P'.repeat(43)
    })
    expect(ohttpMock).not.toHaveBeenCalled()
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('https://api.test/api/mailbox/post')
    expect(init?.method).toBe('POST')
    expect(init?.credentials).toBe('omit')
    const headers = (init?.headers ?? {}) as Record<string, string>
    expect(headers.authorization).toBeUndefined()
    expect(headers.cookie).toBeUndefined()
  })

  it('surfaces MAILBOX_REJECTED reason and PP errors', async () => {
    ohttpMock.mockResolvedValueOnce({
      status: 400,
      headers: [],
      body: encode({ error: 'MAILBOX_REJECTED', reason: 'header_mismatch' })
    })
    await expect(
      postMailboxItems([{ recipientTag: TAG, kind: 'MESSAGE', payload: 'x' }], {
        ppProof: 'P'.repeat(43)
      })
    ).rejects.toMatchObject({
      name: 'MailboxApiError',
      status: 400,
      code: 'MAILBOX_REJECTED',
      reason: 'header_mismatch'
    })

    ohttpMock.mockResolvedValueOnce({
      status: 403,
      headers: [],
      body: encode({ error: 'PP_PROOF_REQUIRED' })
    })
    const error = await postMailboxItems([{ recipientTag: TAG, kind: 'MESSAGE', payload: 'x' }], {
      ppProof: 'P'.repeat(43)
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(MailboxApiError)
    expect((error as InstanceType<typeof MailboxApiError>).code).toBe('PP_PROOF_REQUIRED')
  })
})

describe('pullMailboxItems', () => {
  it('batches tags in the body and maps the response', async () => {
    ohttpMock.mockResolvedValue({
      status: 200,
      headers: [['content-type', 'application/json']],
      body: encode({
        items: [
          {
            seq: '7',
            recipientTag: TAG,
            kind: 'MESSAGE',
            payload: 'payload',
            createdAtBucket: 1997700
          }
        ],
        nextCursor: '7',
        truncated: false
      })
    })

    const page = await pullMailboxItems([TAG, OTHER_TAG, TAG], {
      credentials: [
        { tag: TAG, credential: CRED, grantToken: GRANT },
        { tag: OTHER_TAG, credential: CRED, grantToken: GRANT }
      ],
      after: '5',
      limit: 10
    })

    expect(page).toEqual({
      items: [
        {
          seq: '7',
          recipientTag: TAG,
          kind: 'MESSAGE',
          payload: 'payload',
          createdAtBucket: 1997700
        }
      ],
      nextCursor: '7',
      truncated: false
    })
    const [path, init] = ohttpMock.mock.calls[0]!
    expect(path).toBe('/api/mailbox/pull')
    expect(init?.withToken).toBe(false)
    expect(JSON.parse(new TextDecoder().decode(init?.body as Uint8Array))).toEqual({
      tags: [TAG, OTHER_TAG],
      credentials: [
        { tag: TAG, credential: CRED, grantToken: GRANT },
        { tag: OTHER_TAG, credential: CRED, grantToken: GRANT }
      ],
      after: '5',
      limit: 10
    })
  })

  it('rejects too many tags before sending', async () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg'
    const tags = Array.from({ length: 33 }, (_, index) => 'A'.repeat(42) + alphabet[index])

    await expect(
      pullMailboxItems(tags, {
        credentials: tags.map((tag) => ({ tag, credential: CRED, grantToken: GRANT }))
      })
    ).rejects.toMatchObject({
      code: 'MAILBOX_REJECTED',
      reason: 'too_many_tags'
    })
    expect(ohttpMock).not.toHaveBeenCalled()
  })

  it('unknown tags return an empty page from the server', async () => {
    ohttpMock.mockResolvedValue({
      status: 200,
      headers: [],
      body: encode({ items: [], nextCursor: null, truncated: false })
    })
    expect(
      await pullMailboxItems([TAG], {
        credentials: [{ tag: TAG, credential: CRED, grantToken: GRANT }]
      })
    ).toEqual({
      items: [],
      nextCursor: null,
      truncated: false
    })
  })
})
