// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { viewOnceErasedFields } from '../viewOnce'

const sealedStore = vi.hoisted(() => new Map<string, unknown>())
const sealedKvControl = vi.hoisted(() => ({
  failRead: null as string | null,
  failWrite: null as string | null
}))
vi.mock('@lib/storage/sealedKv', () => ({
  readSealedStringMap: async (key: string) => {
    if (sealedKvControl.failRead === key) throw new Error('KV_READ_FAILED')
    return (sealedStore.get(key) as Record<string, string> | undefined) ?? {}
  },
  writeSealedStringMap: async (key: string, map: Record<string, string>) => {
    if (sealedKvControl.failWrite === key) throw new Error('KV_WRITE_FAILED')
    sealedStore.set(key, map)
  },
  readSealedJson: async <T>(key: string) => {
    if (sealedKvControl.failRead === key) throw new Error('KV_READ_FAILED')
    return sealedStore.has(key) ? (sealedStore.get(key) as T) : null
  },
  writeSealedJson: async (key: string, value: unknown | null) => {
    if (sealedKvControl.failWrite === key) throw new Error('KV_WRITE_FAILED')
    if (value === null) sealedStore.delete(key)
    else sealedStore.set(key, value)
  }
}))

const conversations: {
  value: Array<{
    id: string
    isGroup?: boolean
    participants?: unknown[]
    decryptedMetadata?: unknown
  }>
} = { value: [] }
const authUser: { value: { id: string; usernameHash?: string } | undefined } = {
  value: { id: 'me' }
}
const ktIdentifier: { value: string | undefined } = { value: undefined }
const blockedUserIds: { value: string[] } = { value: [] }
const messageRequests: { value: Record<string, 'PENDING' | 'ACCEPTED' | 'DECLINED'> } = {
  value: {}
}
const bootstrapTokens: { value: Record<string, string> } = { value: {} }
const groupMailboxOverrides: { value: Record<string, Record<string, string>> } = { value: {} }
const privateKey = new Uint8Array(32).fill(7)
const messages: {
  value: Record<string, Array<{ id: string; senderId: string; isViewOnce?: boolean }>>
} = { value: {} }
const vaultMessages: {
  value: Map<string, { id: string; senderId: string; isViewOnce?: boolean }>
} = { value: new Map() }
const pseudonymMap: { value: Record<string, string> } = { value: {} }
const pseudonymMapMissing: { value: boolean } = { value: false }
const failConv2Credential: { value: boolean } = { value: false }
const storeReceivedSessionKey = vi.fn(async (_input?: unknown) => {})
const updateConversationLastMessage = vi.fn()
const updateConversation = vi.fn(async () => {})
const fetchConversationMetadata = vi.fn()
const localContacts = vi.hoisted(() => ({
  records: new Map<string, { pqPublicKey?: string }>()
}))
vi.mock('../contactStore', () => ({
  getContact: async (userId: string) => localContacts.records.get(userId) ?? null,
  upsertContact: async (input: { userId: string; pqPublicKey?: string }) => {
    if (!input.userId) return
    const prev = localContacts.records.get(input.userId)
    localContacts.records.set(input.userId, {
      ...prev,
      ...(input.pqPublicKey ? { pqPublicKey: input.pqPublicKey } : {})
    })
  },
  seedContactsFromConversations: async (
    list: Array<{ isGroup?: boolean; participants?: Array<Record<string, unknown>> }>
  ) => {
    for (const conv of list) {
      if (!conv.isGroup) continue
      for (const participant of conv.participants ?? []) {
        const userId = String(participant.userId ?? participant.id ?? '')
        const devices = Array.isArray(participant.devices)
          ? (participant.devices as Array<Record<string, unknown>>)
          : []
        const key =
          devices.find((device) => typeof device.pqPublicKey === 'string')?.pqPublicKey ??
          participant.pqPublicKey
        if (userId && typeof key === 'string' && key) {
          localContacts.records.set(userId, { pqPublicKey: key })
        }
      }
    }
  }
}))
const authFetch = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({}))
vi.mock('@lib/api', () => ({
  authFetch: (...args: unknown[]) => authFetch(...args)
}))
vi.mock('@lib/keyStorage', () => ({
  getKtIdentifier: async () => ktIdentifier.value
}))
vi.mock('@store/conversation', () => ({
  useConversationStore: {
    getState: () => ({
      conversations: conversations.value,
      updateConversationLastMessage,
      updateConversation
    })
  }
}))
vi.mock('@store/auth', () => ({
  useAuthStore: {
    getState: () => ({
      user: authUser.value,
      blockedUserIds: blockedUserIds.value,
      getPqEncryptionKeyPair: async () => ({
        publicKey: new Uint8Array(32).fill(8),
        privateKey
      }),
      getSigningV2KeyPair: async () => ({
        publicKey: new Uint8Array(32).fill(3),
        secretKey: new Uint8Array(32).fill(4)
      })
    })
  }
}))
vi.mock('@lib/groupPseudonyms', () => ({
  getPseudonymMap: () => (pseudonymMapMissing.value ? undefined : pseudonymMap.value),
  resolvePseudonymToUserId: (_conversationId: string, pseudonym: string) =>
    pseudonymMap.value[pseudonym],
  getBootstrapDeliveryToken: (conversationId: string) => bootstrapTokens.value[conversationId],
  getMyDeliveryToken: () => 'tok-me',
  getGroupMailboxTokenOverride: (conversationId: string, userId: string) =>
    groupMailboxOverrides.value[conversationId]?.[userId],
  getGroupMailboxTokenForUser: (conversationId: string, userId: string) => {
    const conv = conversations.value.find((item) => item.id === conversationId)
    if (!conv?.isGroup) return undefined
    const override = groupMailboxOverrides.value[conversationId]?.[userId]
    if (override) return override
    const meta = conv.decryptedMetadata as
      | { v?: number; deliveryTokenMap?: Record<string, string> }
      | undefined
    if (meta?.v !== 2 && meta?.v !== 3) return undefined
    return meta.deliveryTokenMap?.[userId]
  },
  setGroupMailboxTokenOverride: async (
    conversationId: string,
    userId: string,
    token: string | null
  ) => {
    const next = { ...groupMailboxOverrides.value[conversationId] }
    if (token) next[userId] = token
    else delete next[userId]
    groupMailboxOverrides.value[conversationId] = next
  }
}))
vi.mock('@lib/directMailbox', () => ({
  getDirectMailboxToken: async (conversationId: string, userId: string) =>
    `direct-token:${conversationId}:${userId}`,
  getMyDirectMailboxToken: async (conversationId: string) =>
    authUser.value ? `direct-token:${conversationId}:${authUser.value.id}` : undefined
}))

const addIncomingMessage = vi.fn(async (_conversationId: string, message: unknown) => message)
const updateMessage = vi.fn()
const markViewOnceOpenedByPeer = vi.fn(async (conversationId: string, messageId: string) => {
  const stateTarget = messages.value[conversationId]?.find((m) => m.id === messageId)
  const target = stateTarget ?? vaultMessages.value.get(messageId)
  if (!target || target.isViewOnce !== true) return false
  const owner = pseudonymMap.value[target.senderId] ?? target.senderId
  if (owner !== authUser.value?.id) return false
  if (stateTarget) updateMessage(conversationId, messageId, viewOnceErasedFields('opened'))
  return true
})
const refreshMessageRequest =
  vi.fn<(conversationId: string) => Promise<'PENDING' | 'ACCEPTED' | 'DECLINED' | undefined>>()
vi.mock('@store/message', () => ({
  useMessageStore: {
    getState: () => ({
      addIncomingMessage,
      updateMessage,
      markViewOnceOpenedByPeer,
      messages: messages.value,
      messageRequests: messageRequests.value,
      refreshMessageRequest
    })
  }
}))

vi.mock('@utils/crypto', () => ({
  ensureMyPseudonym: async () => 'pseudo-me',
  getMyPqIdentityKeyB64: async () => 'AQID',
  storeReceivedSessionKey: (input?: unknown) => storeReceivedSessionKey(input),
  getPseudonymMap: () => undefined
}))

const postMailboxItems = vi.fn<
  (
    items: Array<{ recipientTag: string; kind: string; payload: string }>,
    options?: Record<string, unknown>
  ) => Promise<{ written: number; duplicate?: boolean }>
>(async (items) => ({ written: items.length }))
const pullMailboxItems = vi.fn<
  (
    tags: string[],
    options?: { after?: string; limit?: number }
  ) => Promise<{
    items: Array<{
      seq: string
      recipientTag: string
      kind: string
      payload: string
      createdAtBucket: number
    }>
    nextCursor: string | null
    truncated: boolean
  }>
>(async () => ({ items: [], nextCursor: null, truncated: false }))

vi.mock('@lib/mailboxCredential', () => ({
  ensureMailboxCredential: async (conversationId: string, _tag: string) => {
    if (conversationId === 'conv-2' && failConv2Credential.value) throw new Error('NO_CRED')
    return 'C'.repeat(43)
  },
  dropMailboxCredential: async () => {},
  getMailboxMemberTokenForConversation: async (conversationId: string) => {
    const conv = conversations.value.find((item) => item.id === conversationId)
    if (conv?.isGroup) {
      const tokenMap = (
        conv.decryptedMetadata as { deliveryTokenMap?: Record<string, string> } | undefined
      )?.deliveryTokenMap
      return tokenMap?.[authUser.value?.id ?? ''] ?? bootstrapTokens.value[conversationId]
    }
    return authUser.value ? `direct-token:${conversationId}:${authUser.value.id}` : undefined
  }
}))

vi.mock('@lib/conversationAuth', () => ({
  fetchConversationMetadata: (...args: [string]) => fetchConversationMetadata(...args)
}))

vi.mock('@lib/mailbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@lib/mailbox')>()
  return {
    ...actual,
    postMailboxItems: (...args: Parameters<typeof postMailboxItems>) => postMailboxItems(...args),
    pullMailboxItems: (...args: Parameters<typeof pullMailboxItems>) => pullMailboxItems(...args)
  }
})

const privateMailboxGrantToken = 'G'.repeat(43)
vi.mock('@lib/mailboxGrantSecret', () => ({
  getOrCreateMailboxGrantToken: async () => privateMailboxGrantToken
}))

const createSealedSenderPayload = vi.fn<
  (input: Record<string, unknown>) => Promise<{ payload: string }>
>(async (input) => ({ payload: `sealed:${String(input.recipientHandle)}` }))
const openSealedSenderPayload = vi.fn<(input: Record<string, unknown>) => Promise<unknown>>()
vi.mock('@lib/sealedSender', () => ({
  createSealedSenderPayload: (input: Record<string, unknown>) => createSealedSenderPayload(input),
  openSealedSenderPayload: (input: Record<string, unknown>) => openSealedSenderPayload(input)
}))

const takePrivacyPassSendProofForTag = vi.fn(async (_conversationId: string, _tag: string) => ({
  proof: 'P'.repeat(43),
  epoch: 20473
}))
const ensurePrivacyPassSendProofForTag = vi.fn(async (_conversationId: string, _tag: string) => ({
  proof: 'P'.repeat(43),
  epoch: 20473
}))
const dropPrivacyPassSendTokensForTag = vi.fn(async (_conversationId: string, _tag: string) => {})
vi.mock('@lib/privacyPass', () => ({
  takePrivacyPassSendProofForTag: (conversationId: string, tag: string) =>
    takePrivacyPassSendProofForTag(conversationId, tag),
  ensurePrivacyPassSendProofForTag: (conversationId: string, tag: string) =>
    ensurePrivacyPassSendProofForTag(conversationId, tag),
  dropPrivacyPassSendTokensForTag: (conversationId: string, tag: string) =>
    dropPrivacyPassSendTokensForTag(conversationId, tag)
}))

const applyIncomingReceiptContent = vi.fn(
  async (_conversationId: string, _ciphertext: string, _isGroup: boolean) => true
)
vi.mock('@lib/deliveryReceipts', () => ({
  applyIncomingReceiptContent: (conversationId: string, ciphertext: string, isGroup: boolean) =>
    applyIncomingReceiptContent(conversationId, ciphertext, isGroup)
}))

const {
  buildSealedItemForUser,
  mailboxTagForUser,
  markMailboxActive,
  pollMailboxNow,
  pollOwnMailboxOnce,
  postOpaqueMailbox,
  resetMailboxDeliveryForTests,
  sendSealedMessage,
  sendSealedReceipt,
  sendSealedViewOnceOpened,
  setActiveConversation,
  startMailboxDeliveryLoop
} = await import('@lib/mailboxDelivery')
const { deriveMailboxTag } = await import('@lib/mailbox')
const { resetGroupMetadataEventsForTests } = await import('@lib/groupMetadataEvents')

const DEVICE_KEY = 'AQID'
const signingKeyBytes = new Uint8Array(32).fill(3)
const directPeerTag = async () => deriveMailboxTag('direct-token:conv-1:peer')
const directOwnTag = async () => deriveMailboxTag('direct-token:conv-1:me')

function makeConversation() {
  return {
    id: 'conv-1',
    isGroup: false,
    participants: [
      { id: 'me', userId: 'me' },
      {
        id: 'peer',
        userId: 'peer',
        user: {
          id: 'peer',
          pqPublicKey: DEVICE_KEY,
          devices: [{ id: 'd1', pqPublicKey: DEVICE_KEY }]
        }
      }
    ]
  }
}

function openedMessage(
  content: Record<string, unknown>,
  options: { verified?: boolean; conversationId?: string; senderUserId?: string } = {}
) {
  return {
    senderVerified: options.verified ?? true,
    envelope: { kind: 'MESSAGE' },
    inner: {
      version: 1,
      senderUserId: options.senderUserId ?? 'peer',
      senderDeviceKey: new Uint8Array([1, 2]),
      senderSigningKeyV2: signingKeyBytes,
      conversationId: options.conversationId ?? 'conv-1',
      content: JSON.stringify(content),
      signature: new Uint8Array(64)
    }
  }
}

beforeEach(() => {
  sealedStore.clear()
  sealedKvControl.failRead = null
  sealedKvControl.failWrite = null
  conversations.value = [makeConversation()]
  authUser.value = { id: 'me' }
  ktIdentifier.value = undefined
  blockedUserIds.value = []
  messageRequests.value = {}
  messages.value = {}
  vaultMessages.value.clear()
  pseudonymMap.value = {}
  pseudonymMapMissing.value = false
  failConv2Credential.value = false
  bootstrapTokens.value = {}
  groupMailboxOverrides.value = {}
  refreshMessageRequest.mockReset()
  refreshMessageRequest.mockResolvedValue(undefined)
  updateConversationLastMessage.mockClear()
  updateConversation.mockClear()
  fetchConversationMetadata.mockReset()
  localContacts.records.clear()
  authFetch.mockClear()
  postMailboxItems.mockReset()
  postMailboxItems.mockImplementation(async (items) => ({ written: items.length }))
  pullMailboxItems.mockReset()
  pullMailboxItems.mockResolvedValue({ items: [], nextCursor: null, truncated: false })
  createSealedSenderPayload.mockReset()
  createSealedSenderPayload.mockImplementation(async (input) => ({
    payload: `sealed:${String(input.recipientHandle)}`
  }))
  openSealedSenderPayload.mockReset()
  takePrivacyPassSendProofForTag.mockClear()
  ensurePrivacyPassSendProofForTag.mockClear()
  dropPrivacyPassSendTokensForTag.mockClear()
  applyIncomingReceiptContent.mockClear()
  addIncomingMessage.mockClear()
  updateMessage.mockClear()
  markViewOnceOpenedByPeer.mockClear()
  storeReceivedSessionKey.mockReset()
  storeReceivedSessionKey.mockResolvedValue(undefined)
  resetMailboxDeliveryForTests()
  resetGroupMetadataEventsForTests()
})

describe('mailbox tags and sealed send', () => {
  it('derives conversation-scoped direct tags and group delivery-token tags', async () => {
    expect(await mailboxTagForUser('conv-1', 'peer')).toBe(await directPeerTag())
    conversations.value = [
      {
        id: 'group-1',
        isGroup: true,
        decryptedMetadata: { v: 3, deliveryTokenMap: { me: 'tok-me', peer: 'tok-peer' } }
      }
    ]
    expect(await mailboxTagForUser('group-1', 'peer')).toBe(await deriveMailboxTag('tok-peer'))
    expect(await mailboxTagForUser('missing', 'peer')).toBeUndefined()
  })

  it('seals a message per recipient and posts only opaque mailbox fields with a tag proof', async () => {
    const result = await sendSealedMessage('conv-1', {
      id: 'msg-1',
      content: 'ciphertext',
      sessionId: 'sess-1'
    })

    expect(result).toMatchObject({ id: 'msg-1', delivered: 1 })
    expect(postMailboxItems).toHaveBeenCalledTimes(1)
    const [items, options] = postMailboxItems.mock.calls[0]!
    expect(items).toEqual([
      {
        recipientTag: await directPeerTag(),
        kind: 'MESSAGE',
        payload: `sealed:${await directPeerTag()}`
      }
    ])
    expect(options).toEqual({
      ppProof: 'P'.repeat(43),
      ppTag: await directOwnTag(),
      ppEpoch: 20473
    })
    expect(createSealedSenderPayload.mock.calls[0]![0]).toMatchObject({
      kind: 'MESSAGE',
      senderUserId: 'me',
      conversationId: 'conv-1',
      recipientHandle: await directPeerTag(),
      recipientPqPublicKey: new Uint8Array([1, 2, 3])
    })
    const content = JSON.parse(
      (createSealedSenderPayload.mock.calls[0]![0] as { content: string }).content
    )
    expect(content).toMatchObject({
      v: 1,
      id: 'msg-1',
      content: 'ciphertext',
      sessionId: 'sess-1',
      createdAt: expect.any(String)
    })
  })

  it('passes the silent hint to the mailbox post for a whisper message', async () => {
    await sendSealedMessage('conv-1', {
      id: 'msg-whisper',
      content: 'ciphertext',
      silent: true
    })
    const [, options] = postMailboxItems.mock.calls[0]!
    expect(options).toMatchObject({ silent: true })
  })

  it('prefers the raw KT identifier over the server username hash', async () => {
    authUser.value = { id: 'me', usernameHash: 'S'.repeat(43) }
    ktIdentifier.value = 'K'.repeat(43)

    await buildSealedItemForUser('conv-1', 'peer', 'MESSAGE', 'ct')

    expect(createSealedSenderPayload.mock.calls[0]![0]).toMatchObject({
      senderUsernameHash: 'K'.repeat(43)
    })
  })

  it('falls back to the account username hash when the KT identifier is unavailable', async () => {
    authUser.value = { id: 'me', usernameHash: 'S'.repeat(43) }

    await buildSealedItemForUser('conv-1', 'peer', 'MESSAGE', 'ct')

    expect(createSealedSenderPayload.mock.calls[0]![0]).toMatchObject({
      senderUsernameHash: 'S'.repeat(43)
    })
  })

  it('group message seals to the recipient token tag and includes my group pseudonym', async () => {
    conversations.value = [
      {
        id: 'conv-1',
        isGroup: true,
        decryptedMetadata: { v: 3, deliveryTokenMap: { me: 'tok-me', peer: 'tok-peer' } },
        participants: [
          { id: 'me', userId: 'me' },
          { id: 'peer', userId: 'peer', pqPublicKey: DEVICE_KEY }
        ]
      }
    ]
    await sendSealedMessage('conv-1', { id: 'msg-1', content: 'ct' })
    const [items] = postMailboxItems.mock.calls[0]!
    expect(items[0]!.recipientTag).toBe(await deriveMailboxTag('tok-peer'))
    const content = JSON.parse(
      (createSealedSenderPayload.mock.calls[0]![0] as { content: string }).content
    )
    expect(content.sp).toBe('pseudo-me')
  })

  it('uses rotated group mailbox handles for targets and my own tag', async () => {
    conversations.value = [
      {
        id: 'conv-1',
        isGroup: true,
        decryptedMetadata: {
          v: 3,
          deliveryTokenMap: { me: 'tok-me', peer: 'tok-peer' }
        },
        participants: [
          { id: 'me', userId: 'me' },
          { id: 'peer', userId: 'peer', pqPublicKey: DEVICE_KEY }
        ]
      }
    ]
    groupMailboxOverrides.value = {
      'conv-1': { me: 'tok-me-rotated', peer: 'tok-peer-rotated' }
    }
    await sendSealedMessage('conv-1', { id: 'msg-1', content: 'ct' })
    const [items, options] = postMailboxItems.mock.calls[0]!
    expect(items[0]!.recipientTag).toBe(await deriveMailboxTag('tok-peer-rotated'))
    expect(options).toMatchObject({
      ppTag: await deriveMailboxTag('tok-me-rotated')
    })
  })

  it('fails when no recipient can be sealed', async () => {
    conversations.value = [
      {
        id: 'conv-1',
        isGroup: false,
        participants: [{ id: 'peer', userId: 'peer' }]
      }
    ]
    await expect(sendSealedMessage('conv-1', { id: 'm', content: 'c' })).rejects.toThrow(
      'NO_DELIVERABLE_RECIPIENTS'
    )
    expect(postMailboxItems).not.toHaveBeenCalled()
  })

  it('recovers a group participant missing its conversation key from synced local contacts without an account API call', async () => {
    conversations.value = [
      {
        id: 'conv-1',
        isGroup: true,
        decryptedMetadata: {
          v: 3,
          deliveryTokenMap: { me: 'tok-me', peer: 'tok-peer', late: 'tok-late' }
        },
        participants: [
          { id: 'me', userId: 'me' },
          { id: 'peer', userId: 'peer', pqPublicKey: DEVICE_KEY },
          { id: 'late', userId: 'late', pqPublicKey: DEVICE_KEY }
        ]
      }
    ]
    const { seedContactsFromConversations } = await import('../contactStore')
    await seedContactsFromConversations(conversations.value as never)
    conversations.value[0]!.participants = [
      { id: 'me', userId: 'me' },
      { id: 'peer', userId: 'peer', pqPublicKey: DEVICE_KEY },
      { id: 'late', userId: 'late' }
    ]

    const recovered = await sendSealedMessage('conv-1', { id: 'm-rec', content: 'ct' })
    expect(recovered).toMatchObject({ delivered: 2, missingRecipients: [] })
    expect(authFetch).not.toHaveBeenCalled()

    localContacts.records.clear()
    const partial = await sendSealedMessage('conv-1', { id: 'm-part', content: 'ct' })
    expect(partial).toMatchObject({ delivered: 1, missingRecipients: ['late'] })
    expect(authFetch).not.toHaveBeenCalled()
  })

  it('retries once with a fresh proof when the mailbox rejects the first proof', async () => {
    const { MailboxApiError } = await import('@lib/mailbox')
    postMailboxItems
      .mockRejectedValueOnce(new MailboxApiError(403, 'PP_PROOF_SPENT'))
      .mockResolvedValueOnce({ written: 1 })
    await postOpaqueMailbox('conv-1', [
      { recipientTag: (await directPeerTag())!, kind: 'MESSAGE', payload: 'p' }
    ])
    expect(postMailboxItems).toHaveBeenCalledTimes(2)
    expect(dropPrivacyPassSendTokensForTag).toHaveBeenCalledWith('conv-1', await directOwnTag())
  })

  it('retries with a fresh proof when the server epoch changed', async () => {
    const { MailboxApiError } = await import('@lib/mailbox')
    postMailboxItems
      .mockRejectedValueOnce(new MailboxApiError(400, 'PP_EPOCH_MISMATCH'))
      .mockResolvedValueOnce({ written: 1 })
    await postOpaqueMailbox('conv-1', [
      { recipientTag: (await directPeerTag())!, kind: 'MESSAGE', payload: 'p' }
    ])
    expect(postMailboxItems).toHaveBeenCalledTimes(2)
    expect(dropPrivacyPassSendTokensForTag).toHaveBeenCalledWith('conv-1', await directOwnTag())
  })

  it('chunks a large message for more than 32 recipients under the request limit', async () => {
    const recipients = Array.from({ length: 40 }, (_, index) => `peer-${index}`)
    const deliveryTokenMap: Record<string, string> = { me: 'tok-me' }
    for (const recipient of recipients) deliveryTokenMap[recipient] = `tok-${recipient}`
    conversations.value = [
      {
        id: 'conv-1',
        isGroup: true,
        decryptedMetadata: { v: 3, deliveryTokenMap },
        participants: [
          { id: 'me', userId: 'me' },
          ...recipients.map((recipient) => ({
            id: recipient,
            userId: recipient,
            pqPublicKey: DEVICE_KEY
          }))
        ]
      }
    ]
    createSealedSenderPayload.mockImplementation(async () => ({ payload: 'A'.repeat(60_000) }))

    const result = await sendSealedMessage('conv-1', { id: 'big', content: 'c'.repeat(30_000) })

    expect(result.delivered).toBe(40)
    expect(postMailboxItems.mock.calls.length).toBeGreaterThan(2)
    let itemCount = 0
    for (const [items] of postMailboxItems.mock.calls) {
      const chunkBytes = new TextEncoder().encode(JSON.stringify(items)).length
      expect(chunkBytes).toBeLessThanOrEqual(700 * 1024)
      expect(items.length).toBeLessThanOrEqual(32)
      itemCount += items.length
    }
    expect(itemCount).toBe(40)
  })

  it('builds receipt and view-once items addressed to the sender tag', async () => {
    await sendSealedReceipt('conv-1', 'peer', 'receipt-cipher')
    expect(createSealedSenderPayload.mock.calls[0]![0]).toMatchObject({
      kind: 'RECEIPT',
      recipientHandle: await directPeerTag()
    })
    await sendSealedViewOnceOpened('conv-1', 'm-1', 'peer')
    expect(createSealedSenderPayload.mock.calls[1]![0]).toMatchObject({
      kind: 'VIEW_ONCE',
      recipientHandle: await directPeerTag()
    })
    expect(
      JSON.parse((createSealedSenderPayload.mock.calls[1]![0] as { content: string }).content)
    ).toEqual({
      v: 1,
      messageId: 'm-1',
      conversationId: 'conv-1'
    })
  })

  it('queues a failed view-once open report and retries it on the next poll', async () => {
    postMailboxItems.mockRejectedValueOnce(new Error('network down'))
    await expect(sendSealedViewOnceOpened('conv-1', 'm-retry', 'peer')).rejects.toThrow(
      'network down'
    )

    const ownTag = (await directOwnTag())!
    pullMailboxItems.mockResolvedValue({
      items: [],
      nextCursor: null,
      truncated: false
    })
    await pollOwnMailboxOnce()

    expect(postMailboxItems).toHaveBeenCalledTimes(2)
    const retriedItems = postMailboxItems.mock.calls[1]![0]
    expect(retriedItems[0]).toMatchObject({ kind: 'VIEW_ONCE' })
    expect(
      JSON.parse((createSealedSenderPayload.mock.calls[1]![0] as { content: string }).content)
    ).toEqual({ v: 1, messageId: 'm-retry', conversationId: 'conv-1' })
    expect(ownTag).toBeTruthy()
  })
})

describe('sealed mailbox receive path', () => {
  it('pulls only my tags over the anonymous mailbox and stores a verified MESSAGE', async () => {
    const ownTag = (await directOwnTag())!
    pullMailboxItems.mockResolvedValue({
      items: [
        {
          seq: '5',
          recipientTag: ownTag,
          kind: 'MESSAGE',
          payload: 'sealed-item',
          createdAtBucket: 1997700
        }
      ],
      nextCursor: '5',
      truncated: false
    })
    openSealedSenderPayload.mockResolvedValue(
      openedMessage({
        id: 'm-1',
        content: 'encrypted-content',
        sessionId: 's-1',
        createdAt: '2026-12-22T08:00:00.000Z'
      })
    )

    expect(await pollOwnMailboxOnce()).toBe(1)
    const { mailboxHandleEpoch, deriveMailboxTagSeed, deriveMailboxTagFromSeed } =
      await import('@lib/mailbox')
    const tagSeed = await deriveMailboxTagSeed('direct-token:conv-1:me')
    const epoch = mailboxHandleEpoch()
    const ownTags = await Promise.all(
      [0, 1, 2].map((offset) => deriveMailboxTagFromSeed(tagSeed, epoch - offset))
    )
    expect(pullMailboxItems).toHaveBeenCalledWith(ownTags, {
      credentials: ownTags.map((tag) => ({
        tag,
        credential: 'C'.repeat(43),
        grantToken: privateMailboxGrantToken
      })),
      limit: 200
    })
    expect(openSealedSenderPayload.mock.calls[0]![0]).toMatchObject({
      payload: 'sealed-item',
      recipientHandle: ownTag,
      recipientPqPrivateKey: privateKey
    })
    expect(addIncomingMessage).toHaveBeenCalledTimes(1)
    const [conversationId, message] = addIncomingMessage.mock.calls[0]!
    expect(conversationId).toBe('conv-1')
    expect(message).toMatchObject({
      id: 'm-1',
      conversationId: 'conv-1',
      senderId: 'peer',
      content: 'encrypted-content',
      sessionId: 's-1',
      isViewOnce: false
    })
  })

  it('delivers two sealed messages in mailbox seq order', async () => {
    const ownTag = (await directOwnTag())!
    pullMailboxItems.mockResolvedValue({
      items: [
        {
          seq: '8',
          recipientTag: ownTag,
          kind: 'MESSAGE',
          payload: 'sealed-high',
          createdAtBucket: 1997700
        },
        {
          seq: '7',
          recipientTag: ownTag,
          kind: 'MESSAGE',
          payload: 'sealed-low',
          createdAtBucket: 1997700
        }
      ],
      nextCursor: '8',
      truncated: false
    })
    openSealedSenderPayload
      .mockResolvedValueOnce(openedMessage({ id: 'm-low', content: 'c-low' }))
      .mockResolvedValueOnce(openedMessage({ id: 'm-high', content: 'c-high' }))

    expect(await pollOwnMailboxOnce()).toBe(2)
    expect(addIncomingMessage.mock.calls.map((call) => (call[1] as { id: string }).id)).toEqual([
      'm-low',
      'm-high'
    ])
  })

  it('uses the bootstrap delivery token for an invited group before metadata decrypts', async () => {
    conversations.value = [
      {
        id: 'group-1',
        isGroup: true,
        participants: [{ id: 'me', userId: 'me' }]
      }
    ]
    bootstrapTokens.value['group-1'] = 'invite-token'
    expect(await mailboxTagForUser('group-1', 'me')).toBe(await deriveMailboxTag('invite-token'))
    expect(await mailboxTagForUser('group-1', 'peer')).toBeUndefined()
  })

  it('drops messages from a blocked sender, a DECLINED request, and holds PENDING previews', async () => {
    const ownTag = (await directOwnTag())!
    pullMailboxItems.mockResolvedValue({
      items: [
        { seq: '1', recipientTag: ownTag, kind: 'MESSAGE', payload: 'a', createdAtBucket: 1 },
        { seq: '2', recipientTag: ownTag, kind: 'MESSAGE', payload: 'b', createdAtBucket: 1 },
        { seq: '3', recipientTag: ownTag, kind: 'MESSAGE', payload: 'c', createdAtBucket: 1 }
      ],
      nextCursor: null,
      truncated: false
    })
    openSealedSenderPayload.mockResolvedValue(openedMessage({ id: 'm-1', content: 'c' }))

    blockedUserIds.value = ['peer']
    expect(await pollOwnMailboxOnce()).toBe(0)
    expect(addIncomingMessage).not.toHaveBeenCalled()

    resetMailboxDeliveryForTests()
    sealedStore.clear()
    blockedUserIds.value = []
    messageRequests.value = { 'conv-1': 'DECLINED' }
    expect(await pollOwnMailboxOnce()).toBe(0)
    expect(addIncomingMessage).not.toHaveBeenCalled()

    resetMailboxDeliveryForTests()
    sealedStore.clear()
    messageRequests.value = { 'conv-1': 'PENDING' }
    expect(await pollOwnMailboxOnce()).toBe(3)
    expect(addIncomingMessage).toHaveBeenCalledTimes(3)
    expect(updateConversationLastMessage).not.toHaveBeenCalled()
  })

  it('drops a group message whose verified sender does not own the pseudonym', async () => {
    conversations.value = [
      {
        id: 'conv-1',
        isGroup: true,
        decryptedMetadata: { v: 3, deliveryTokenMap: { me: 'tok-me', peer: 'tok-peer' } },
        participants: [
          { id: 'me', userId: 'me' },
          { id: 'peer', userId: 'peer', pqPublicKey: DEVICE_KEY },
          { id: 'victim', userId: 'victim', pqPublicKey: DEVICE_KEY }
        ]
      }
    ]
    pseudonymMap.value = { 'pseudo-victim': 'victim' }
    const ownTag = (await deriveMailboxTag('tok-me'))!
    pullMailboxItems.mockResolvedValue({
      items: [
        { seq: '11', recipientTag: ownTag, kind: 'MESSAGE', payload: 'x', createdAtBucket: 1 }
      ],
      nextCursor: null,
      truncated: false
    })
    openSealedSenderPayload.mockResolvedValue(
      openedMessage({ id: 'm-spoof', content: 'c', sp: 'pseudo-victim' })
    )

    expect(await pollOwnMailboxOnce()).toBe(0)
    expect(addIncomingMessage).not.toHaveBeenCalled()
  })

  it('retries a group message until metadata is available after more than three polls', async () => {
    vi.useFakeTimers()
    try {
      conversations.value = [
        {
          id: 'conv-1',
          isGroup: true,
          decryptedMetadata: { v: 3, deliveryTokenMap: { me: 'tok-me', peer: 'tok-peer' } },
          participants: [
            { id: 'me', userId: 'me' },
            { id: 'peer', userId: 'peer', pqPublicKey: DEVICE_KEY }
          ]
        }
      ]
      pseudonymMap.value = { 'pseudo-peer': 'peer' }
      pseudonymMapMissing.value = true
      const ownTag = (await deriveMailboxTag('tok-me'))!
      pullMailboxItems.mockResolvedValue({
        items: [
          { seq: '30', recipientTag: ownTag, kind: 'MESSAGE', payload: 'x', createdAtBucket: 1 }
        ],
        nextCursor: null,
        truncated: false
      })
      openSealedSenderPayload.mockResolvedValue(
        openedMessage({ id: 'm-late-meta', content: 'c', sp: 'pseudo-peer' })
      )

      expect(await pollOwnMailboxOnce()).toBe(0)
      expect(addIncomingMessage).not.toHaveBeenCalled()
      for (let attempt = 0; attempt < 3; attempt += 1) {
        vi.advanceTimersByTime(300_000)
        expect(await pollOwnMailboxOnce()).toBe(0)
      }
      expect(addIncomingMessage).not.toHaveBeenCalled()

      pseudonymMapMissing.value = false
      vi.advanceTimersByTime(300_000)
      expect(await pollOwnMailboxOnce()).toBe(1)
      expect(addIncomingMessage).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('passes the idempotency key and counts a duplicate replay as delivered', async () => {
    postMailboxItems.mockResolvedValueOnce({ written: 0, duplicate: true })
    const result = await sendSealedMessage('conv-1', {
      id: 'msg-1',
      content: 'ciphertext',
      idempotencyKey: 'conv-1:temp-1'
    })
    expect(result.delivered).toBe(1)
    expect(postMailboxItems).toHaveBeenCalledTimes(1)
    const [, options] = postMailboxItems.mock.calls[0]!
    expect(options).toMatchObject({ idempotencyKey: 'conv-1:temp-1:0' })
  })

  it('defers an unverified sender item and delivers it on a later poll once trust confirms', async () => {
    const ownTag = (await directOwnTag())!
    pullMailboxItems.mockResolvedValueOnce({
      items: [
        { seq: '9', recipientTag: ownTag, kind: 'MESSAGE', payload: 'x', createdAtBucket: 1 }
      ],
      nextCursor: null,
      truncated: false
    })
    openSealedSenderPayload
      .mockResolvedValueOnce(openedMessage({ id: 'm-deferred', content: 'c' }, { verified: false }))
      .mockResolvedValueOnce(openedMessage({ id: 'm-deferred', content: 'c' }))

    expect(await pollOwnMailboxOnce()).toBe(0)
    expect(addIncomingMessage).not.toHaveBeenCalled()

    pullMailboxItems.mockResolvedValue({
      items: [],
      nextCursor: null,
      truncated: false
    })
    expect(await pollOwnMailboxOnce()).toBe(1)
    expect(addIncomingMessage).toHaveBeenCalledTimes(1)
  })

  it('restores deferred unverified items from sealed KV after a restart', async () => {
    const ownTag = (await directOwnTag())!
    pullMailboxItems.mockResolvedValueOnce({
      items: [
        { seq: '9', recipientTag: ownTag, kind: 'MESSAGE', payload: 'x', createdAtBucket: 1 }
      ],
      nextCursor: null,
      truncated: false
    })
    openSealedSenderPayload
      .mockResolvedValueOnce(openedMessage({ id: 'm-deferred', content: 'c' }, { verified: false }))
      .mockResolvedValueOnce(openedMessage({ id: 'm-deferred', content: 'c' }))

    expect(await pollOwnMailboxOnce()).toBe(0)
    resetMailboxDeliveryForTests()
    pullMailboxItems.mockResolvedValue({ items: [], nextCursor: null, truncated: false })
    expect(await pollOwnMailboxOnce()).toBe(1)
    expect(addIncomingMessage).toHaveBeenCalledTimes(1)
  })

  it('loads persisted cursors after a transient read failure instead of starting empty', async () => {
    const ownTag = (await directOwnTag())!
    pullMailboxItems.mockResolvedValueOnce({
      items: [
        { seq: '70', recipientTag: ownTag, kind: 'MESSAGE', payload: 'x', createdAtBucket: 1 }
      ],
      nextCursor: null,
      truncated: false
    })
    openSealedSenderPayload.mockResolvedValueOnce(openedMessage({ id: 'm-load', content: 'c' }))
    expect(await pollOwnMailboxOnce()).toBe(1)

    resetMailboxDeliveryForTests()
    sealedKvControl.failRead = 'nyx_mailbox_cursors_v1'
    pullMailboxItems.mockClear()
    await expect(pollOwnMailboxOnce()).rejects.toThrow('KV_READ_FAILED')
    expect(pullMailboxItems).not.toHaveBeenCalled()

    sealedKvControl.failRead = null
    pullMailboxItems.mockResolvedValue({ items: [], nextCursor: null, truncated: false })
    expect(await pollOwnMailboxOnce()).toBe(0)
    expect(pullMailboxItems.mock.calls[0]![1]?.after).toBe('70')
  })

  it('keeps state dirty after a write failure and persists it on the next poll', async () => {
    const ownTag = (await directOwnTag())!
    pullMailboxItems.mockResolvedValueOnce({
      items: [
        { seq: '80', recipientTag: ownTag, kind: 'MESSAGE', payload: 'x', createdAtBucket: 1 }
      ],
      nextCursor: null,
      truncated: false
    })
    openSealedSenderPayload.mockResolvedValueOnce(openedMessage({ id: 'm-persist', content: 'c' }))
    sealedKvControl.failWrite = 'nyx_mailbox_processed_v1'
    await expect(pollOwnMailboxOnce()).rejects.toThrow('KV_WRITE_FAILED')

    sealedKvControl.failWrite = null
    pullMailboxItems.mockResolvedValue({ items: [], nextCursor: null, truncated: false })
    expect(await pollOwnMailboxOnce()).toBe(0)
    expect(sealedStore.get('nyx_mailbox_processed_v1')).toContain('80')
    expect(sealedStore.get('nyx_mailbox_cursors_v1')).toEqual({ [ownTag]: '80' })
  })

  it('holds the cursor when the deferred queue is full instead of dropping items', async () => {
    const ownTag = (await directOwnTag())!
    const items = Array.from({ length: 201 }, (_, index) => ({
      seq: String(index + 1),
      recipientTag: ownTag,
      kind: 'MESSAGE',
      payload: `x${index}`,
      createdAtBucket: 1
    }))
    pullMailboxItems.mockResolvedValueOnce({ items, nextCursor: null, truncated: false })
    openSealedSenderPayload.mockResolvedValue(
      openedMessage({ id: 'm-deferred', content: 'c' }, { verified: false })
    )

    expect(await pollOwnMailboxOnce()).toBe(0)
    pullMailboxItems.mockResolvedValue({ items: [], nextCursor: null, truncated: false })
    await pollOwnMailboxOnce()
    expect(pullMailboxItems.mock.calls[1]![1]?.after).toBe('200')
  })

  it('skips unverified senders and conversation mismatches', async () => {
    const ownTag = (await directOwnTag())!
    pullMailboxItems.mockResolvedValue({
      items: [
        { seq: '1', recipientTag: ownTag, kind: 'MESSAGE', payload: 'a', createdAtBucket: 1 },
        { seq: '2', recipientTag: ownTag, kind: 'MESSAGE', payload: 'b', createdAtBucket: 1 }
      ],
      nextCursor: null,
      truncated: false
    })
    openSealedSenderPayload
      .mockResolvedValueOnce(openedMessage({ id: 'm1', content: 'c' }, { verified: false }))
      .mockResolvedValueOnce(
        openedMessage({ id: 'm2', content: 'c' }, { conversationId: 'conv-2' })
      )

    expect(await pollOwnMailboxOnce()).toBe(0)
    expect(addIncomingMessage).not.toHaveBeenCalled()
  })

  it('applies RECEIPT and VIEW_ONCE items from the same pull', async () => {
    messages.value = { 'conv-1': [{ id: 'm-9', senderId: 'me', isViewOnce: true }] }
    const ownTag = (await directOwnTag())!
    pullMailboxItems.mockResolvedValue({
      items: [
        { seq: '6', recipientTag: ownTag, kind: 'RECEIPT', payload: 'r', createdAtBucket: 1 },
        { seq: '7', recipientTag: ownTag, kind: 'VIEW_ONCE', payload: 'v', createdAtBucket: 1 }
      ],
      nextCursor: null,
      truncated: false
    })
    openSealedSenderPayload
      .mockResolvedValueOnce({
        senderVerified: true,
        envelope: { kind: 'RECEIPT' },
        inner: {
          version: 1,
          senderUserId: 'peer',
          senderDeviceKey: new Uint8Array([1]),
          senderSigningKeyV2: signingKeyBytes,
          conversationId: 'conv-1',
          content: JSON.stringify({ v: 1, ciphertext: 'receipt-ct' }),
          signature: new Uint8Array(64)
        }
      })
      .mockResolvedValueOnce({
        senderVerified: true,
        envelope: { kind: 'VIEW_ONCE' },
        inner: {
          version: 1,
          senderUserId: 'peer',
          senderDeviceKey: new Uint8Array([1]),
          senderSigningKeyV2: signingKeyBytes,
          conversationId: 'conv-1',
          content: JSON.stringify({ v: 1, messageId: 'm-9' }),
          signature: new Uint8Array(64)
        }
      })

    expect(await pollOwnMailboxOnce()).toBe(2)
    expect(applyIncomingReceiptContent).toHaveBeenCalledWith('conv-1', 'receipt-ct', false)
    expect(updateMessage).toHaveBeenCalledWith('conv-1', 'm-9', viewOnceErasedFields('opened'))
  })

  it('accepts a VIEW_ONCE control for my own message with a pseudonym sender id', async () => {
    messages.value = { 'conv-1': [{ id: 'm-pseudo', senderId: 'pseudo-me', isViewOnce: true }] }
    pseudonymMap.value = { 'pseudo-me': 'me' }
    const ownTag = (await directOwnTag())!
    pullMailboxItems.mockResolvedValue({
      items: [
        { seq: '13', recipientTag: ownTag, kind: 'VIEW_ONCE', payload: 'vp', createdAtBucket: 1 }
      ],
      nextCursor: null,
      truncated: false
    })
    openSealedSenderPayload.mockResolvedValueOnce({
      senderVerified: true,
      envelope: { kind: 'VIEW_ONCE' },
      inner: {
        version: 1,
        senderUserId: 'peer',
        senderDeviceKey: new Uint8Array([1]),
        senderSigningKeyV2: signingKeyBytes,
        conversationId: 'conv-1',
        content: JSON.stringify({ v: 1, messageId: 'm-pseudo' }),
        signature: new Uint8Array(64)
      }
    })

    expect(await pollOwnMailboxOnce()).toBe(1)
    expect(updateMessage).toHaveBeenCalledWith('conv-1', 'm-pseudo', viewOnceErasedFields('opened'))
  })

  it('accepts a VIEW_ONCE control whose target is only in the vault', async () => {
    vaultMessages.value.set('m-vault', { id: 'm-vault', senderId: 'me', isViewOnce: true })
    const ownTag = (await directOwnTag())!
    pullMailboxItems.mockResolvedValue({
      items: [
        { seq: '15', recipientTag: ownTag, kind: 'VIEW_ONCE', payload: 'vv', createdAtBucket: 1 }
      ],
      nextCursor: null,
      truncated: false
    })
    openSealedSenderPayload.mockResolvedValueOnce({
      senderVerified: true,
      envelope: { kind: 'VIEW_ONCE' },
      inner: {
        version: 1,
        senderUserId: 'peer',
        senderDeviceKey: new Uint8Array([1]),
        senderSigningKeyV2: signingKeyBytes,
        conversationId: 'conv-1',
        content: JSON.stringify({ v: 1, messageId: 'm-vault' }),
        signature: new Uint8Array(64)
      }
    })

    expect(await pollOwnMailboxOnce()).toBe(1)
    expect(markViewOnceOpenedByPeer).toHaveBeenCalledWith('conv-1', 'm-vault')
    expect(updateMessage).not.toHaveBeenCalled()
  })

  it('ignores a VIEW_ONCE control for my ordinary message', async () => {
    messages.value = { 'conv-1': [{ id: 'm-normal', senderId: 'me' }] }
    const ownTag = (await directOwnTag())!
    pullMailboxItems.mockResolvedValue({
      items: [
        { seq: '14', recipientTag: ownTag, kind: 'VIEW_ONCE', payload: 'vn', createdAtBucket: 1 }
      ],
      nextCursor: null,
      truncated: false
    })
    openSealedSenderPayload.mockResolvedValueOnce({
      senderVerified: true,
      envelope: { kind: 'VIEW_ONCE' },
      inner: {
        version: 1,
        senderUserId: 'peer',
        senderDeviceKey: new Uint8Array([1]),
        senderSigningKeyV2: signingKeyBytes,
        conversationId: 'conv-1',
        content: JSON.stringify({ v: 1, messageId: 'm-normal' }),
        signature: new Uint8Array(64)
      }
    })

    expect(await pollOwnMailboxOnce()).toBe(0)
    expect(updateMessage).not.toHaveBeenCalled()
  })

  it("ignores a VIEW_ONCE control that targets someone else's message", async () => {
    messages.value = { 'conv-1': [{ id: 'm-other', senderId: 'peer' }] }
    const ownTag = (await directOwnTag())!
    pullMailboxItems.mockResolvedValue({
      items: [
        { seq: '12', recipientTag: ownTag, kind: 'VIEW_ONCE', payload: 'v1', createdAtBucket: 1 }
      ],
      nextCursor: null,
      truncated: false
    })
    openSealedSenderPayload.mockResolvedValueOnce({
      senderVerified: true,
      envelope: { kind: 'VIEW_ONCE' },
      inner: {
        version: 1,
        senderUserId: 'peer',
        senderDeviceKey: new Uint8Array([1]),
        senderSigningKeyV2: signingKeyBytes,
        conversationId: 'conv-1',
        content: JSON.stringify({ v: 1, messageId: 'm-other' }),
        signature: new Uint8Array(64)
      }
    })

    expect(await pollOwnMailboxOnce()).toBe(0)
    expect(updateMessage).not.toHaveBeenCalled()
  })

  it('keeps a failing KEY_ENVELOPE deferred beyond three polls and handles the next row', async () => {
    vi.useFakeTimers()
    try {
      const { encodeMailboxPayload } = await import('@lib/groupMailbox')
      const ownTag = (await directOwnTag())!
      pullMailboxItems.mockResolvedValue({
        items: [
          {
            seq: '50',
            recipientTag: ownTag,
            kind: 'KEY_ENVELOPE',
            payload: 'bad',
            createdAtBucket: 1
          },
          { seq: '51', recipientTag: ownTag, kind: 'RECEIPT', payload: 'ok', createdAtBucket: 1 }
        ],
        nextCursor: null,
        truncated: false
      })
      openSealedSenderPayload.mockImplementation(async (input) => {
        if (String(input.payload) === 'ok') {
          return {
            senderVerified: true,
            envelope: { kind: 'RECEIPT' },
            inner: {
              version: 1,
              senderUserId: 'peer',
              senderDeviceKey: new Uint8Array([1]),
              senderSigningKeyV2: signingKeyBytes,
              conversationId: 'conv-1',
              content: JSON.stringify({ v: 1, ciphertext: 'receipt-ct' }),
              signature: new Uint8Array(64)
            }
          }
        }
        return {
          senderVerified: true,
          envelope: { kind: 'KEY_ENVELOPE' },
          inner: {
            version: 1,
            senderUserId: 'peer',
            senderDeviceKey: new Uint8Array([1]),
            senderSigningKeyV2: signingKeyBytes,
            conversationId: 'conv-1',
            content: encodeMailboxPayload({ k: 'bad-key', t: DEVICE_KEY, sp: 'pseudo-peer' }),
            signature: new Uint8Array(64)
          }
        }
      })
      storeReceivedSessionKey.mockRejectedValue(new Error('DECRYPTION_FAILED'))

      expect(await pollOwnMailboxOnce()).toBe(1)
      expect(storeReceivedSessionKey).toHaveBeenCalledTimes(1)
      expect(applyIncomingReceiptContent).toHaveBeenCalledTimes(1)

      pullMailboxItems.mockResolvedValue({ items: [], nextCursor: null, truncated: false })
      for (let attempt = 0; attempt < 4; attempt += 1) {
        vi.advanceTimersByTime(300_000)
        await pollOwnMailboxOnce()
      }
      expect(storeReceivedSessionKey).toHaveBeenCalledTimes(5)
      expect(applyIncomingReceiptContent).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries a failed KEY_ENVELOPE on the next poll instead of losing it', async () => {
    const { encodeMailboxPayload } = await import('@lib/groupMailbox')
    const ownTag = (await directOwnTag())!
    pullMailboxItems.mockResolvedValue({
      items: [
        {
          seq: '50',
          recipientTag: ownTag,
          kind: 'KEY_ENVELOPE',
          payload: 'env',
          createdAtBucket: 1
        }
      ],
      nextCursor: null,
      truncated: false
    })
    openSealedSenderPayload.mockResolvedValue({
      senderVerified: true,
      envelope: { kind: 'KEY_ENVELOPE' },
      inner: {
        version: 1,
        senderUserId: 'peer',
        senderDeviceKey: new Uint8Array([1]),
        senderSigningKeyV2: signingKeyBytes,
        conversationId: 'conv-1',
        content: encodeMailboxPayload({ k: 'group-key', t: DEVICE_KEY, sp: 'pseudo-peer' }),
        signature: new Uint8Array(64)
      }
    })
    storeReceivedSessionKey.mockRejectedValueOnce(new Error('STORE_FAILED'))

    expect(await pollOwnMailboxOnce()).toBe(0)
    expect(await pollOwnMailboxOnce()).toBe(1)
    expect(storeReceivedSessionKey).toHaveBeenCalledTimes(2)
  })

  it('keeps a per-tag cursor when one credential fails', async () => {
    conversations.value = [makeConversation(), { id: 'conv-2', isGroup: false, participants: [] }]
    failConv2Credential.value = true
    const conv1Tag = (await directOwnTag())!
    const conv2Tag = (await deriveMailboxTag('direct-token:conv-2:me'))!
    pullMailboxItems.mockImplementation(async (tags, options) => {
      if (tags.includes(conv1Tag)) {
        return {
          items: [
            {
              seq: '100',
              recipientTag: conv1Tag,
              kind: 'RECEIPT',
              payload: 'receipt:conv-1',
              createdAtBucket: 1
            }
          ],
          nextCursor: null,
          truncated: false
        }
      }
      if (options?.after) return { items: [], nextCursor: null, truncated: false }
      return {
        items: [
          {
            seq: '50',
            recipientTag: conv2Tag,
            kind: 'RECEIPT',
            payload: 'receipt:conv-2',
            createdAtBucket: 1
          }
        ],
        nextCursor: null,
        truncated: false
      }
    })
    openSealedSenderPayload.mockImplementation(async (input) => {
      const conversationId = String(input.payload).split(':')[1] === 'conv-2' ? 'conv-2' : 'conv-1'
      return {
        senderVerified: true,
        envelope: { kind: 'RECEIPT' },
        inner: {
          version: 1,
          senderUserId: 'peer',
          senderDeviceKey: new Uint8Array([1]),
          senderSigningKeyV2: signingKeyBytes,
          conversationId,
          content: JSON.stringify({ v: 1, ciphertext: 'receipt-ct' }),
          signature: new Uint8Array(64)
        }
      }
    })

    expect(await pollOwnMailboxOnce()).toBe(1)
    failConv2Credential.value = false
    expect(await pollOwnMailboxOnce()).toBe(1)
    const conv2Call = pullMailboxItems.mock.calls.find(([tags]) => !tags.includes(conv1Tag))
    expect(conv2Call).toBeDefined()
    expect(conv2Call![1]?.after).toBeUndefined()
  })

  it('does not overwrite report evidence when a duplicate message id is rejected', async () => {
    const ownTag = (await directOwnTag())!
    pullMailboxItems.mockResolvedValue({
      items: [
        { seq: '20', recipientTag: ownTag, kind: 'MESSAGE', payload: 'first', createdAtBucket: 1 },
        { seq: '21', recipientTag: ownTag, kind: 'MESSAGE', payload: 'second', createdAtBucket: 1 }
      ],
      nextCursor: null,
      truncated: false
    })
    openSealedSenderPayload
      .mockResolvedValueOnce(openedMessage({ id: 'dup', content: 'original' }))
      .mockResolvedValueOnce(openedMessage({ id: 'dup', content: 'spoof' }))
    messages.value = {}
    let storedMessages = messages.value
    addIncomingMessage.mockImplementation(async (_conversationId, message) => {
      const existing = storedMessages['conv-1']?.find((m) => m.id === 'dup')
      if (existing) return existing as never
      storedMessages['conv-1'] = [...(storedMessages['conv-1'] ?? []), message as never]
      return message as never
    })
    messages.value = storedMessages

    expect(await pollOwnMailboxOnce()).toBe(2)
    expect(addIncomingMessage).toHaveBeenCalledTimes(2)
  })

  it('applies sealed mailbox handle control messages and drops blocked senders', async () => {
    const ownTag = (await directOwnTag())!
    const rotated = 'H'.repeat(43)
    pullMailboxItems.mockResolvedValue({
      items: [
        { seq: '8', recipientTag: ownTag, kind: 'COVER', payload: 'h1', createdAtBucket: 1 },
        { seq: '9', recipientTag: ownTag, kind: 'COVER', payload: 'h2', createdAtBucket: 1 }
      ],
      nextCursor: null,
      truncated: false
    })
    const cover = (senderUserId: string, token: string) => ({
      senderVerified: true,
      envelope: { kind: 'COVER' },
      inner: {
        version: 1,
        senderUserId,
        senderDeviceKey: new Uint8Array([1]),
        senderSigningKeyV2: signingKeyBytes,
        conversationId: 'conv-1',
        content: JSON.stringify({ v: 1, mailboxHandle: { token } }),
        signature: new Uint8Array(64)
      }
    })
    openSealedSenderPayload
      .mockResolvedValueOnce(cover('peer', rotated))
      .mockResolvedValueOnce(cover('blocked', 'X'.repeat(43)))
    blockedUserIds.value = ['blocked']

    expect(await pollOwnMailboxOnce()).toBe(0)
    expect(groupMailboxOverrides.value['conv-1']?.peer).toBe(rotated)
    expect(groupMailboxOverrides.value['conv-1']?.blocked).toBeUndefined()
  })

  it('replies with my rotated handle when a new member requests handles on my next poll', async () => {
    conversations.value = [
      {
        id: 'group-1',
        isGroup: true,
        decryptedMetadata: { v: 3, deliveryTokenMap: { me: 'tok-me', bob: 'tok-bob' } },
        participants: [
          { id: 'me', userId: 'me' },
          { id: 'bob', userId: 'bob', pqPublicKey: DEVICE_KEY }
        ]
      }
    ]
    groupMailboxOverrides.value = { 'group-1': { me: 'R'.repeat(43) } }
    const ownTag = (await deriveMailboxTag('tok-me'))!
    pullMailboxItems.mockResolvedValue({
      items: [
        { seq: '20', recipientTag: ownTag, kind: 'COVER', payload: 'req', createdAtBucket: 1 }
      ],
      nextCursor: null,
      truncated: false
    })
    openSealedSenderPayload.mockResolvedValueOnce({
      senderVerified: true,
      envelope: { kind: 'COVER' },
      inner: {
        version: 1,
        senderUserId: 'bob',
        senderDeviceKey: new Uint8Array([1]),
        senderSigningKeyV2: signingKeyBytes,
        conversationId: 'group-1',
        content: JSON.stringify({ v: 1, requestHandles: true }),
        signature: new Uint8Array(64)
      }
    })

    expect(await pollOwnMailboxOnce()).toBe(0)
    expect(postMailboxItems).toHaveBeenCalledTimes(1)
    const [items] = postMailboxItems.mock.calls[0]!
    expect(items).toHaveLength(1)
    expect(items[0]!.recipientTag).toBe(await deriveMailboxTag('tok-bob'))
    expect(createSealedSenderPayload.mock.calls[0]![0]).toMatchObject({ kind: 'COVER' })
    expect(
      JSON.parse(
        String((createSealedSenderPayload.mock.calls[0]![0] as { content: string }).content)
      )
    ).toEqual({ v: 1, mailboxHandle: { token: 'R'.repeat(43) } })
  })

  it('keeps a COVER handle request pending and retries when the reply send fails', async () => {
    conversations.value = [
      {
        id: 'group-1',
        isGroup: true,
        decryptedMetadata: { v: 3, deliveryTokenMap: { me: 'tok-me', bob: 'tok-bob' } },
        participants: [
          { id: 'me', userId: 'me' },
          { id: 'bob', userId: 'bob', pqPublicKey: DEVICE_KEY }
        ]
      }
    ]
    groupMailboxOverrides.value = { 'group-1': { me: 'R'.repeat(43) } }
    const ownTag = (await deriveMailboxTag('tok-me'))!
    pullMailboxItems.mockResolvedValueOnce({
      items: [
        { seq: '21', recipientTag: ownTag, kind: 'COVER', payload: 'req', createdAtBucket: 1 }
      ],
      nextCursor: null,
      truncated: false
    })
    openSealedSenderPayload.mockResolvedValue({
      senderVerified: true,
      envelope: { kind: 'COVER' },
      inner: {
        version: 1,
        senderUserId: 'bob',
        senderDeviceKey: new Uint8Array([1]),
        senderSigningKeyV2: signingKeyBytes,
        conversationId: 'group-1',
        content: JSON.stringify({ v: 1, requestHandles: true }),
        signature: new Uint8Array(64)
      }
    })
    postMailboxItems
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce({ written: 1 })

    expect(await pollOwnMailboxOnce()).toBe(0)
    expect(postMailboxItems).toHaveBeenCalledTimes(1)

    pullMailboxItems.mockResolvedValue({ items: [], nextCursor: null, truncated: false })
    expect(await pollOwnMailboxOnce()).toBe(0)
    expect(postMailboxItems).toHaveBeenCalledTimes(2)
    const [items] = postMailboxItems.mock.calls[1]!
    expect(items[0]!.recipientTag).toBe(await deriveMailboxTag('tok-bob'))

    expect(await pollOwnMailboxOnce()).toBe(0)
    expect(postMailboxItems).toHaveBeenCalledTimes(2)
  })

  it('refreshes group metadata on a sealed META notice', async () => {
    const ownTag = (await directOwnTag())!
    pullMailboxItems.mockResolvedValue({
      items: [{ seq: '10', recipientTag: ownTag, kind: 'META', payload: 'm1', createdAtBucket: 1 }],
      nextCursor: null,
      truncated: false
    })
    openSealedSenderPayload.mockResolvedValueOnce({
      senderVerified: true,
      envelope: { kind: 'META' },
      inner: {
        version: 1,
        senderUserId: 'peer',
        senderDeviceKey: new Uint8Array([1]),
        senderSigningKeyV2: signingKeyBytes,
        conversationId: 'conv-1',
        content: JSON.stringify({ v: 1, metadata: true }),
        signature: new Uint8Array(64)
      }
    })
    fetchConversationMetadata.mockResolvedValueOnce({ encryptedMetadata: 'new-metadata' })

    expect(await pollOwnMailboxOnce()).toBe(0)
    expect(fetchConversationMetadata).toHaveBeenCalledWith('conv-1')
    expect(updateConversation).toHaveBeenCalledWith('conv-1', {
      encryptedMetadata: 'new-metadata'
    })
  })

  it('never calls the server when there are no own tags', async () => {
    authUser.value = undefined
    expect(await pollOwnMailboxOnce()).toBe(0)
    expect(pullMailboxItems).not.toHaveBeenCalled()
  })

  it('polls only the active conversation tag and preserves the other conversation cursor', async () => {
    conversations.value = [
      makeConversation(),
      {
        id: 'conv-2',
        isGroup: false,
        participants: [
          { id: 'me', userId: 'me' },
          { id: 'peer', userId: 'peer', pqPublicKey: DEVICE_KEY }
        ]
      }
    ]
    const tag1 = (await directOwnTag())!
    const tag2 = (await deriveMailboxTag('direct-token:conv-2:me'))!
    pullMailboxItems.mockResolvedValueOnce({
      items: [{ seq: '1', recipientTag: tag1, kind: 'MESSAGE', payload: 'x', createdAtBucket: 1 }],
      nextCursor: '1',
      truncated: false
    })
    openSealedSenderPayload.mockResolvedValue(openedMessage({ id: 'm-1', content: 'c' }))
    expect(await pollOwnMailboxOnce()).toBe(1)

    pullMailboxItems.mockClear()
    expect(await pollOwnMailboxOnce({ conversationIds: ['conv-2'] })).toBe(0)
    expect(pullMailboxItems).toHaveBeenCalledTimes(1)
    const activeTags = pullMailboxItems.mock.calls[0]![0] as string[]
    expect(activeTags).toContain(tag2)
    expect(activeTags).not.toContain(tag1)
    expect(
      (pullMailboxItems.mock.calls[0]![1] as { after?: string } | undefined)?.after
    ).toBeUndefined()

    pullMailboxItems.mockClear()
    pullMailboxItems.mockResolvedValue({ items: [], nextCursor: null, truncated: false })
    await pollOwnMailboxOnce()
    const cursorCalls = pullMailboxItems.mock.calls.filter((call) =>
      (call[0] as string[]).includes(tag1)
    )
    expect(cursorCalls).toHaveLength(1)
    expect((cursorCalls[0]![1] as { after?: string } | undefined)?.after).toBe('1')
  })

  it('loop runs and stops cleanly', async () => {
    vi.useFakeTimers()
    try {
      const poll = vi.fn(async () => 0)
      const stop = startMailboxDeliveryLoop({ intervalMs: 5_000, poll })
      await vi.advanceTimersByTimeAsync(1_500)
      expect(poll).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(poll).toHaveBeenCalledTimes(2)
      stop()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(poll).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('adaptive loop polls every 15s while idle', async () => {
    vi.useFakeTimers()
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    try {
      const poll = vi.fn(async () => 0)
      const stop = startMailboxDeliveryLoop({ poll })
      await vi.advanceTimersByTimeAsync(1_500)
      expect(poll).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(14_999)
      expect(poll).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(poll).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(15_000)
      expect(poll).toHaveBeenCalledTimes(3)
      stop()
    } finally {
      random.mockRestore()
      vi.useRealTimers()
    }
  })

  it('adaptive loop wakes an idle delay when a new conversation or foreground event arrives', async () => {
    vi.useFakeTimers()
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    try {
      const poll = vi.fn(async () => 0)
      const stop = startMailboxDeliveryLoop({ poll })
      await vi.advanceTimersByTimeAsync(1_500)
      expect(poll).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(poll).toHaveBeenCalledTimes(1)
      markMailboxActive()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(poll).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(poll).toHaveBeenCalledTimes(3)
      stop()
    } finally {
      random.mockRestore()
      vi.useRealTimers()
    }
  })

  it('adaptive loop polls every 2s for 60s after activity, then returns to 15s', async () => {
    vi.useFakeTimers()
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    try {
      const poll = vi.fn().mockResolvedValueOnce(1).mockResolvedValue(0)
      const stop = startMailboxDeliveryLoop({ poll })
      await vi.advanceTimersByTimeAsync(1_500)
      expect(poll).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1_999)
      expect(poll).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(poll).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(poll).toHaveBeenCalledTimes(31)
      await vi.advanceTimersByTimeAsync(12_999)
      expect(poll).toHaveBeenCalledTimes(31)
      await vi.advanceTimersByTimeAsync(1)
      expect(poll).toHaveBeenCalledTimes(32)
      stop()
    } finally {
      random.mockRestore()
      vi.useRealTimers()
    }
  })

  it('adaptive loop stops while hidden and polls immediately when visible again', async () => {
    vi.useFakeTimers()
    const original = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    let visibility: DocumentVisibilityState = 'visible'
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility
    })
    try {
      const poll = vi.fn(async () => 0)
      const stop = startMailboxDeliveryLoop({ poll })
      await vi.advanceTimersByTimeAsync(1_500)
      expect(poll).toHaveBeenCalledTimes(1)

      visibility = 'hidden'
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(60_000)
      expect(poll).toHaveBeenCalledTimes(1)

      visibility = 'visible'
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(0)
      expect(poll).toHaveBeenCalledTimes(2)
      stop()
    } finally {
      if (original) Object.defineProperty(document, 'visibilityState', original)
      vi.useRealTimers()
    }
  })

  it('adaptive loop keeps polling while hidden when pollWhenHidden is set', async () => {
    vi.useFakeTimers()
    const original = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden' as DocumentVisibilityState
    })
    try {
      const poll = vi.fn(async () => 0)
      const stop = startMailboxDeliveryLoop({ poll, pollWhenHidden: true })
      await vi.advanceTimersByTimeAsync(1_500)
      expect(poll).toHaveBeenCalledTimes(1)
      stop()
    } finally {
      if (original) Object.defineProperty(document, 'visibilityState', original)
      vi.useRealTimers()
    }
  })

  it('active conversation polls every 2s while all tags refresh every 15s', async () => {
    vi.useFakeTimers()
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    try {
      const pollAll = vi.fn(async () => 0)
      const pollActive = vi.fn(async (_conversationId: string) => 0)
      const stop = startMailboxDeliveryLoop({ poll: pollAll, pollActive })
      await vi.advanceTimersByTimeAsync(1_500)
      expect(pollAll).toHaveBeenCalledTimes(1)

      setActiveConversation('conv-1')
      await vi.advanceTimersByTimeAsync(0)
      expect(pollActive).toHaveBeenCalledTimes(1)
      expect(pollActive).toHaveBeenLastCalledWith('conv-1')

      await vi.advanceTimersByTimeAsync(2_000)
      expect(pollActive).toHaveBeenCalledTimes(2)
      expect(pollAll).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(14_000)
      expect(pollActive.mock.calls.length).toBeGreaterThanOrEqual(7)
      expect(pollAll).toHaveBeenCalledTimes(2)

      pollMailboxNow()
      await vi.advanceTimersByTimeAsync(0)
      expect(pollAll).toHaveBeenCalledTimes(3)

      stop()
    } finally {
      setActiveConversation(null)
      random.mockRestore()
      vi.useRealTimers()
    }
  })
})

describe('buildSealedItemForUser', () => {
  it('returns undefined when the target has no PQ key', async () => {
    conversations.value = [
      { id: 'conv-1', isGroup: false, participants: [{ id: 'peer', userId: 'peer' }] }
    ]
    expect(await buildSealedItemForUser('conv-1', 'peer', 'MESSAGE', 'x')).toBeUndefined()
  })
})
