// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  PQ_V2_DOMAINS,
  buildGroupInviteClaimMessage,
  deriveGroupInviteClaimTag,
  sealedSenderBytesToBase64Url
} from '@nyx/shared'

interface ClaimInit {
  method?: string
  headers?: [string, string][]
  body?: Uint8Array
  withToken?: boolean
}
interface SigningKeys {
  publicKey: Uint8Array
  secretKey: Uint8Array
}

const ohttpEnabled = vi.fn(() => true)
const ohttpFetch =
  vi.fn<
    (
      path: string,
      init?: ClaimInit
    ) => Promise<{ status: number; body: Uint8Array; headers: unknown[] }>
  >()
const ohttpServerAvailable = vi.fn(async () => true)
const workerMlDsaSign = vi.fn<
  (message: Uint8Array, secretKey: Uint8Array, domain?: string) => Promise<Uint8Array>
>(async () => new Uint8Array(3309).fill(7))
const getSigningV2KeyPair = vi.fn<() => Promise<SigningKeys | undefined>>(async () => ({
  publicKey: new Uint8Array(1952).fill(3),
  secretKey: new Uint8Array(32).fill(4)
}))
const fetchMock = vi.fn()
const rememberBootstrapDeliveryToken = vi.fn(async (_conversationId: string, _token: string) => {})
const addOrUpdateConversation = vi.fn()
const saveConversation = vi.fn(async () => {})

vi.mock('@lib/api', () => ({
  authFetch: vi.fn(),
  getApiBaseUrl: () => 'https://api.example.test'
}))
vi.mock('@lib/ohttpClient', () => ({
  ohttpEnabled: () => ohttpEnabled(),
  ohttpFetch: (path: string, init?: ClaimInit) => ohttpFetch(path, init),
  ohttpServerAvailable: () => ohttpServerAvailable()
}))
vi.mock('@lib/crypto-worker-proxy', () => ({
  workerMlDsaSign: (message: Uint8Array, secretKey: Uint8Array, domain?: string) =>
    workerMlDsaSign(message, secretKey, domain)
}))
vi.mock('@store/auth', () => ({
  useAuthStore: {
    getState: () => ({ getSigningV2KeyPair })
  }
}))
vi.mock('@lib/groupPseudonyms', () => ({
  rememberBootstrapDeliveryToken: (conversationId: string, token: string) =>
    rememberBootstrapDeliveryToken(conversationId, token)
}))
vi.mock('@store/conversation', () => ({
  useConversationStore: {
    getState: () => ({ addOrUpdateConversation })
  }
}))
vi.mock('@lib/shadowVaultDb', () => ({
  shadowVault: { saveConversation }
}))

const { claimGroupInvites } = await import('@lib/groupInvites')

function jsonResult(status: number, value: unknown) {
  return { status, body: new TextEncoder().encode(JSON.stringify(value)), headers: [] }
}

beforeEach(() => {
  vi.clearAllMocks()
  ohttpEnabled.mockReturnValue(true)
  ohttpServerAvailable.mockResolvedValue(true)
  ohttpFetch.mockReset()
  fetchMock.mockReset()
  workerMlDsaSign.mockResolvedValue(new Uint8Array(3309).fill(7))
  getSigningV2KeyPair.mockResolvedValue({
    publicKey: new Uint8Array(1952).fill(3),
    secretKey: new Uint8Array(32).fill(4)
  })
  vi.stubGlobal('fetch', fetchMock)
})

describe('claimGroupInvites', () => {
  it('claims over OHTTP with a device-key proof and stores each valid invite', async () => {
    ohttpFetch.mockResolvedValue(
      jsonResult(200, {
        invites: [
          {
            conversation: { id: 'group-1', isGroup: true, encryptedMetadata: 'sealed-meta' },
            deliveryToken: 'T'.repeat(43)
          },
          { conversation: { id: 'bad' }, deliveryToken: 123 }
        ]
      })
    )

    const claimed = await claimGroupInvites()

    expect(ohttpFetch).toHaveBeenCalledWith(
      '/api/groups/invites/claim',
      expect.objectContaining({
        method: 'POST',
        withToken: false,
        headers: [['content-type', 'application/json']]
      })
    )
    const sent = JSON.parse(new TextDecoder().decode(ohttpFetch.mock.calls[0]![1]!.body)) as {
      claimTag: string
      signingKeyV2: string
      signature: string
    }
    expect(sent.claimTag).toBe(deriveGroupInviteClaimTag(new Uint8Array(1952).fill(3)))
    expect(sent.signingKeyV2).toBe(sealedSenderBytesToBase64Url(new Uint8Array(1952).fill(3)))
    expect(workerMlDsaSign).toHaveBeenCalledWith(
      buildGroupInviteClaimMessage(sent.claimTag),
      new Uint8Array(32).fill(4),
      PQ_V2_DOMAINS.INVITE_CLAIM
    )
    expect(claimed).toHaveLength(1)
    expect(rememberBootstrapDeliveryToken).toHaveBeenCalledWith('group-1', 'T'.repeat(43))
    expect(addOrUpdateConversation).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'group-1', isGroup: true, participants: [] })
    )
    expect(saveConversation).toHaveBeenCalledTimes(1)
  })

  it('returns an empty list when the claim fails and retries successfully later', async () => {
    ohttpFetch.mockRejectedValueOnce(new Error('offline'))
    expect(await claimGroupInvites()).toEqual([])
    expect(addOrUpdateConversation).not.toHaveBeenCalled()

    ohttpFetch.mockResolvedValueOnce(
      jsonResult(200, {
        invites: [
          {
            conversation: { id: 'group-1', isGroup: true, encryptedMetadata: 'sealed-meta' },
            deliveryToken: 'T'.repeat(43)
          }
        ]
      })
    )
    const retried = await claimGroupInvites()
    expect(retried).toHaveLength(1)
    expect(rememberBootstrapDeliveryToken).toHaveBeenCalledWith('group-1', 'T'.repeat(43))
  })

  it('uses a direct credential-free POST when OHTTP is disabled', async () => {
    ohttpEnabled.mockReturnValue(false)
    fetchMock.mockResolvedValue({
      status: 403,
      arrayBuffer: async () => new TextEncoder().encode('{"error":"INVITE_CLAIM_REJECTED"}').buffer
    })
    expect(await claimGroupInvites()).toEqual([])
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.example.test/api/groups/invites/claim',
      expect.objectContaining({ method: 'POST', credentials: 'omit' })
    )
    expect(ohttpFetch).not.toHaveBeenCalled()
  })

  it('does not claim when the device signing key is unavailable', async () => {
    getSigningV2KeyPair.mockResolvedValue(undefined)
    expect(await claimGroupInvites()).toEqual([])
    expect(ohttpFetch).not.toHaveBeenCalled()
  })
})
