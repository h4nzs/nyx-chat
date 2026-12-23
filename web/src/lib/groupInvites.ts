// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Claim offline group invites with an anonymous device-key proof instead of an
// account JWT; the server hands over the sealed delivery token until TTL.
import {
  PQ_V2_DOMAINS,
  buildGroupInviteClaimMessage,
  deriveGroupInviteClaimTag,
  sealedSenderBytesToBase64Url,
  type Conversation
} from '@nyx/shared'
import { getApiBaseUrl } from './api'
import { CLIENT_VERSION_HEADER, CLIENT_VERSION_VALUE } from './clientVersion'
import { rememberBootstrapDeliveryToken } from './groupPseudonyms'
import { ohttpEnabled, ohttpFetch, ohttpServerAvailable } from './ohttpClient'
import { workerMlDsaSign } from './crypto-worker-proxy'
import { useAuthStore } from '@store/auth'
import { useConversationStore } from '@store/conversation'

const CLAIM_PATH = '/api/groups/invites/claim'

export interface ClaimedGroupInvite {
  conversation: Conversation
  deliveryToken: string
}

async function buildClaimPayload(): Promise<{
  claimTag: string
  signingKeyV2: string
  signature: string
} | null> {
  const signingKeys = await useAuthStore.getState().getSigningV2KeyPair()
  if (!signingKeys) return null
  const claimTag = deriveGroupInviteClaimTag(signingKeys.publicKey)
  const signature = await workerMlDsaSign(
    buildGroupInviteClaimMessage(claimTag),
    signingKeys.secretKey,
    PQ_V2_DOMAINS.INVITE_CLAIM
  )
  return {
    claimTag,
    signingKeyV2: sealedSenderBytesToBase64Url(signingKeys.publicKey),
    signature: sealedSenderBytesToBase64Url(signature)
  }
}

async function claimRequest(body: string): Promise<{ status: number; body: Uint8Array }> {
  if (ohttpEnabled()) {
    // Fail closed: never retry the sealed claim directly when OHTTP fails.
    await ohttpServerAvailable()
    return ohttpFetch(CLAIM_PATH, {
      method: 'POST',
      headers: [['content-type', 'application/json']],
      body: new TextEncoder().encode(body),
      withToken: false
    })
  }
  const response = await fetch(`${getApiBaseUrl()}${CLAIM_PATH}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [CLIENT_VERSION_HEADER]: CLIENT_VERSION_VALUE
    },
    body,
    credentials: 'omit',
    signal: AbortSignal.timeout(30_000)
  })
  return { status: response.status, body: new Uint8Array(await response.arrayBuffer()) }
}

export async function claimGroupInvites(): Promise<ClaimedGroupInvite[]> {
  let response: { invites?: unknown }
  try {
    const payload = await buildClaimPayload()
    if (!payload) return []
    const result = await claimRequest(JSON.stringify(payload))
    if (result.status < 200 || result.status >= 300) return []
    const text = new TextDecoder().decode(result.body)
    response = text ? (JSON.parse(text) as { invites?: unknown }) : {}
  } catch {
    return []
  }
  const invites = Array.isArray(response?.invites) ? response.invites : []
  const claimed: ClaimedGroupInvite[] = []
  for (const raw of invites) {
    const record = raw as { conversation?: Conversation; deliveryToken?: unknown }
    if (!record?.conversation?.id || typeof record.deliveryToken !== 'string') continue
    const conversation: Conversation = {
      ...record.conversation,
      isGroup: true,
      participants: record.conversation.participants ?? []
    }
    await rememberBootstrapDeliveryToken(conversation.id, record.deliveryToken)
    useConversationStore.getState().addOrUpdateConversation(conversation)
    try {
      const { shadowVault } = await import('@lib/shadowVaultDb')
      await shadowVault.saveConversation(conversation)
    } catch {}
    claimed.push({ conversation, deliveryToken: record.deliveryToken })
  }
  return claimed
}
