// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest'

const kv = new Map<string, unknown>()
vi.mock('@lib/storage/appKv', () => ({
  getKvStore: async () => ({
    get: async (key: string) => kv.get(key),
    put: async (row: { key: string; value: unknown }) => {
      kv.set(row.key, row.value)
    }
  })
}))
vi.mock('@lib/keychainDb', () => ({
  encryptValueAtRest: async (value: string) => `ENC1:${value}`,
  decryptValueAtRest: async (value: string) => (value.startsWith('ENC1:') ? value.slice(5) : null)
}))

const authFetchMock = vi.fn<
  (
    path: string,
    options?: Record<string, unknown>
  ) => Promise<{ success: boolean; reportId: string }>
>(async () => ({ success: true, reportId: 'report-1' }))
vi.mock('@lib/api', () => ({
  authFetch: (path: string, options?: Record<string, unknown>) => authFetchMock(path, options)
}))

const {
  rememberSealedSenderAssertion,
  getSealedSenderAssertion,
  reportSealedSenderMessage,
  resetSealedSenderAssertionsForTests
} = await import('../sealedSenderReport')

const ASSERTION = {
  kind: 'MESSAGE',
  conversationId: 'conv-1',
  recipientHandle: 'A'.repeat(43),
  content: 'ciphertext',
  bucket: 1234,
  senderUserId: 'sender-1',
  senderSigningKeyV2: 'signing-key',
  sig: 'signature'
}

beforeEach(() => {
  kv.clear()
  authFetchMock.mockClear()
  resetSealedSenderAssertionsForTests()
})

describe('sealed sender report-reveal', () => {
  it('stores the assertion sealed and returns it by message id', async () => {
    await rememberSealedSenderAssertion('msg-1', ASSERTION)
    expect(await getSealedSenderAssertion('msg-1')).toEqual(ASSERTION)
    expect(String(kv.get('nyx_sealed_assertions_v1'))).not.toContain('sender-1')
  })

  it('does not overwrite an existing assertion for the same message id', async () => {
    await rememberSealedSenderAssertion('msg-1', ASSERTION)
    await rememberSealedSenderAssertion('msg-1', {
      ...ASSERTION,
      senderUserId: 'other-sender'
    })
    expect(await getSealedSenderAssertion('msg-1')).toEqual(ASSERTION)
  })

  it('sends the stored assertion with the reason to the reveal route', async () => {
    await rememberSealedSenderAssertion('msg-1', ASSERTION)
    expect(await reportSealedSenderMessage('msg-1', 'spam')).toEqual({
      success: true,
      reportId: 'report-1'
    })
    const [path, init] = authFetchMock.mock.calls[0]!
    expect(path).toBe('/api/reports/reveal')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({ ...ASSERTION, reason: 'spam' })
  })

  it('fails when no assertion was stored for the message', async () => {
    await expect(reportSealedSenderMessage('missing', 'spam')).rejects.toThrow(
      'SEALED_ASSERTION_UNAVAILABLE'
    )
    expect(authFetchMock).not.toHaveBeenCalled()
  })
})
