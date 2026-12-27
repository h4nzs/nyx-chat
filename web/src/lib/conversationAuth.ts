// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { api, ApiError, authFetch, type ApiRequestOptions } from './api'
import { ohttpFetch, ohttpServerAvailable } from './ohttpClient'
import {
  deriveConversationToken,
  getMyDeliveryToken,
  getMyGroupMailboxToken
} from './groupPseudonyms'
import { deriveMailboxTagSeed, mailboxRequest, MailboxApiError } from './mailbox'
import { getOrCreateMailboxGrantToken } from './mailboxGrantSecret'
import { useConversationStore } from '@store/conversation'
import { createLogger } from './logger'

const logger = createLogger('lib/conversationAuth')

export const CONVERSATION_TOKEN_HEADERS = {
  token: 'X-Nyx-Conversation-Token',
  epoch: 'X-Nyx-Token-Epoch',
  time: 'X-Nyx-Token-Time',
  proof: 'X-Nyx-Token-Proof'
} as const

const STATE_KEY_PREFIX = 'nyx_conversation_token_v1:'
const PROOF_WINDOW_SECONDS = 60

interface CredentialState {
  token?: string
  epoch: number
}

const memoryCache = new Map<string, CredentialState>()
const pending = new Map<string, Promise<CredentialState>>()
const enrolledGroups = new Set<string>()

function stateKey(conversationId: string): string {
  return `${STATE_KEY_PREFIX}${conversationId}`
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const source = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength
  ) as ArrayBuffer
  const digest = await crypto.subtle.digest('SHA-256', source)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

async function hmacBase64Url(token: string, material: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(new TextEncoder().encode(token)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    toArrayBuffer(new TextEncoder().encode(material))
  )
  return bytesToBase64Url(new Uint8Array(signature))
}

export async function conversationProof(
  token: string,
  request: { method: string; path: string; body: string | null; timestamp: number }
): Promise<string> {
  const digest = await sha256Hex(new TextEncoder().encode(request.body ?? ''))
  return hmacBase64Url(
    token,
    [request.method.toUpperCase(), request.path, digest, String(request.timestamp)].join('\n')
  )
}

async function readState(conversationId: string): Promise<CredentialState | null> {
  try {
    const [{ getKvStore }, { decryptValueAtRest }] = await Promise.all([
      import('@lib/storage/appKv'),
      import('@lib/keychainDb')
    ])
    const sealed = await (await getKvStore()).get<string>(stateKey(conversationId))
    if (!sealed) return null
    const plain = await decryptValueAtRest(sealed)
    if (!plain) return null
    const parsed = JSON.parse(plain) as { token?: unknown; epoch?: unknown }
    if (typeof parsed.epoch !== 'number') return null
    return {
      epoch: parsed.epoch,
      ...(typeof parsed.token === 'string' ? { token: parsed.token } : {})
    }
  } catch {
    return null
  }
}

async function writeState(conversationId: string, state: CredentialState): Promise<void> {
  memoryCache.set(conversationId, state)
  try {
    const [{ getKvStore }, { encryptValueAtRest }] = await Promise.all([
      import('@lib/storage/appKv'),
      import('@lib/keychainDb')
    ])
    await (
      await getKvStore()
    ).put({
      key: stateKey(conversationId),
      value: await encryptValueAtRest(JSON.stringify(state))
    })
  } catch {}
}

async function fetchEpoch(conversationId: string): Promise<number> {
  const { tokenEpoch } = await authFetch<{ tokenEpoch: number }>(
    `/api/conversations/${encodeURIComponent(conversationId)}/membership-token`
  )
  if (typeof tokenEpoch !== 'number') throw new Error('CONVERSATION_TOKEN_UNAVAILABLE')
  return tokenEpoch
}

function conversationIsGroup(conversationId: string): boolean | null {
  const conv = useConversationStore
    .getState()
    .conversations.find((item) => item.id === conversationId)
  if (!conv) return null
  return conv.isGroup === true
}

async function enrollOwnToken(
  conversationId: string,
  token: string,
  mailboxGrantToken?: string,
  mailboxTagToken?: string
): Promise<number> {
  const response = await authFetch<{ tokenEpoch: number }>(
    `/api/conversations/${encodeURIComponent(conversationId)}/membership-token`,
    {
      method: 'POST',
      body: JSON.stringify({
        token,
        ...(mailboxGrantToken ? { mailboxGrantToken } : {}),
        ...(mailboxTagToken ? { mailboxTagToken } : {})
      })
    }
  )
  if (typeof response.tokenEpoch !== 'number') throw new Error('CONVERSATION_TOKEN_UNAVAILABLE')
  return response.tokenEpoch
}

async function directMailboxTagToken(conversationId: string): Promise<string | undefined> {
  try {
    const { getMyDirectMailboxToken } = await import('./directMailbox')
    const memberToken = await getMyDirectMailboxToken(conversationId)
    return memberToken ? await deriveMailboxTagSeed(memberToken) : undefined
  } catch {
    return undefined
  }
}

async function groupMailboxTagToken(conversationId: string, token: string): Promise<string> {
  return deriveMailboxTagSeed(getMyGroupMailboxToken(conversationId) ?? token)
}

async function enrollGroupToken(
  conversationId: string,
  token: string,
  grantToken: string,
  tagToken: string
): Promise<boolean> {
  try {
    await enrollOwnToken(conversationId, token, grantToken, tagToken)
    return true
  } catch (error) {
    logger.warn('[ConversationAuth] group token enrollment failed:', error)
    return false
  }
}

async function resolveCredential(conversationId: string): Promise<CredentialState> {
  const cached = memoryCache.get(conversationId)
  if (cached?.token) return cached

  const stored = await readState(conversationId)
  const epochHint = cached?.epoch ?? stored?.epoch
  const isGroup = conversationIsGroup(conversationId)
  if (isGroup === null) throw new Error('CONVERSATION_TOKEN_UNAVAILABLE')

  if (isGroup) {
    const token = getMyDeliveryToken(conversationId)
    if (!token) throw new Error('CONVERSATION_TOKEN_UNAVAILABLE')
    const grantToken = await getOrCreateMailboxGrantToken(conversationId)
    const tagToken = await groupMailboxTagToken(conversationId, token)
    if (
      !enrolledGroups.has(conversationId) &&
      (await enrollGroupToken(conversationId, token, grantToken, tagToken))
    ) {
      enrolledGroups.add(conversationId)
    }
    const epoch = epochHint ?? (await fetchEpoch(conversationId))
    await writeState(conversationId, { epoch })
    return { token, epoch }
  }

  let token: string
  try {
    token = await deriveConversationToken(conversationId)
  } catch (error) {
    if (!stored?.token) throw error
    return { token: stored.token, epoch: epochHint ?? (await fetchEpoch(conversationId)) }
  }
  const grantToken = await getOrCreateMailboxGrantToken(conversationId)
  const tagToken = await directMailboxTagToken(conversationId)
  if (stored?.token === token) {
    return { token, epoch: epochHint ?? (await fetchEpoch(conversationId)) }
  }
  const epoch = await enrollOwnToken(conversationId, token, grantToken, tagToken)
  const state: CredentialState = { token, epoch }
  await writeState(conversationId, state)
  return state
}

async function credentialOnce(conversationId: string): Promise<CredentialState> {
  let inflight = pending.get(conversationId)
  if (!inflight) {
    inflight = resolveCredential(conversationId).finally(() => pending.delete(conversationId))
    pending.set(conversationId, inflight)
  }
  return inflight
}

export async function ensureConversationCredential(conversationId: string): Promise<void> {
  await credentialOnce(conversationId)
}

// Renews the daily mailbox grant anonymously; a cleared membership hash or a
// stale tag seed re-enrolls the membership token with the current handle.
export async function renewMembershipGrant(
  conversationId: string,
  options: { forceReenroll?: boolean } = {}
): Promise<boolean> {
  const isGroup = conversationIsGroup(conversationId) === true
  let groupToken: string | undefined
  let directToken: string | undefined
  let conversationToken: string | undefined
  let grantToken: string | undefined

  grantToken = await getOrCreateMailboxGrantToken(conversationId)
  if (isGroup) {
    groupToken = getMyDeliveryToken(conversationId)
    if (!groupToken) return false
  } else {
    try {
      const { getMyDirectMailboxToken } = await import('./directMailbox')
      directToken = await getMyDirectMailboxToken(conversationId)
    } catch {
      directToken = undefined
    }
    if (!directToken) return false
    try {
      conversationToken = await deriveConversationToken(conversationId)
    } catch {
      conversationToken = (await readState(conversationId))?.token
    }
    if (!conversationToken) return false
  }

  if (!options.forceReenroll) {
    try {
      await mailboxRequest('/api/mailbox/grant', { grantToken })
      return true
    } catch (error) {
      const apiError = error as MailboxApiError
      if (!(apiError instanceof MailboxApiError) || apiError.status !== 404) {
        logger.warn('[ConversationAuth] mailbox grant renewal failed:', error)
        return false
      }
    }
  }

  try {
    if (isGroup) {
      const tagToken = await groupMailboxTagToken(conversationId, groupToken!)
      await enrollOwnToken(conversationId, groupToken!, grantToken, tagToken)
      enrolledGroups.add(conversationId)
    } else {
      const tagToken = await deriveMailboxTagSeed(directToken!)
      await enrollOwnToken(conversationId, conversationToken!, grantToken, tagToken)
    }
    return true
  } catch (error) {
    logger.warn('[ConversationAuth] mailbox grant re-enrollment failed:', error)
    return false
  }
}

function proofPath(path: string): string {
  const query = path.indexOf('?')
  return query === -1 ? path : path.slice(0, query)
}

async function buildHeaders(
  credential: CredentialState,
  method: string,
  path: string,
  body: string | null
): Promise<Record<string, string>> {
  const timestamp = Math.floor(Date.now() / 1000)
  return {
    [CONVERSATION_TOKEN_HEADERS.token]: credential.token!,
    [CONVERSATION_TOKEN_HEADERS.epoch]: String(credential.epoch),
    [CONVERSATION_TOKEN_HEADERS.time]: String(timestamp),
    [CONVERSATION_TOKEN_HEADERS.proof]: await conversationProof(credential.token!, {
      method,
      path: proofPath(path),
      body,
      timestamp
    })
  }
}

export async function fetchConversationMetadata<T = unknown>(conversationId: string): Promise<T> {
  return conversationFetch<T>(
    conversationId,
    `/api/conversations/${encodeURIComponent(conversationId)}/metadata`,
    { viaOhttp: true }
  )
}

export interface ConversationFetchOptions extends ApiRequestOptions {
  viaOhttp?: boolean
}

async function ohttpJson<T>(
  path: string,
  method: string,
  headers: Record<string, string>,
  body: string | null
): Promise<T> {
  const headerEntries: [string, string][] = Object.entries(headers)
  if (body !== null) headerEntries.push(['content-type', 'application/json'])
  const result = await ohttpFetch(path, {
    method,
    headers: headerEntries,
    body: body !== null ? new TextEncoder().encode(body) : undefined,
    withToken: false
  })
  const text = new TextDecoder().decode(result.body)
  if (result.status >= 400) throw new ApiError(result.status, text || `HTTP ${result.status}`)
  return (text ? JSON.parse(text) : null) as T
}

export async function conversationFetch<T = unknown>(
  conversationId: string,
  path: string,
  options: ConversationFetchOptions = {}
): Promise<T> {
  const { viaOhttp, ...requestOptions } = options
  const method = (requestOptions.method ?? 'GET').toUpperCase()
  const body = typeof requestOptions.body === 'string' ? requestOptions.body : null
  let credential = await credentialOnce(conversationId)
  let headers = await buildHeaders(credential, method, path, body)

  try {
    if (viaOhttp === true && (await ohttpServerAvailable())) {
      return await ohttpJson<T>(path, method, headers, body)
    }
    return await api<T>(path, {
      ...requestOptions,
      method,
      headers: { ...(requestOptions.headers as Record<string, string> | undefined), ...headers },
      anonymous: true
    })
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    const staleEpoch = error.status === 403 && String(error.message).includes('TOKEN_EPOCH_STALE')
    const expiredToken = error.status === 403 && String(error.message).includes('TOKEN_EXPIRED')
    const unknownToken = error.status === 401
    if (!staleEpoch && !unknownToken && !expiredToken) throw error

    memoryCache.delete(conversationId)
    const isGroup = conversationIsGroup(conversationId) === true
    if (isGroup && !staleEpoch) throw error

    let token: string
    let epoch: number
    if (isGroup) {
      const groupToken = getMyDeliveryToken(conversationId)
      if (!groupToken) throw error
      token = groupToken
      epoch = await fetchEpoch(conversationId)
    } else {
      token = await deriveConversationToken(conversationId)
      epoch =
        unknownToken || expiredToken
          ? await enrollOwnToken(
              conversationId,
              token,
              await getOrCreateMailboxGrantToken(conversationId),
              await directMailboxTagToken(conversationId)
            )
          : await fetchEpoch(conversationId)
    }
    credential = { token, epoch }
    await writeState(conversationId, isGroup ? { epoch } : credential)
    headers = await buildHeaders(credential, method, path, body)
    if (viaOhttp === true && (await ohttpServerAvailable())) {
      return await ohttpJson<T>(path, method, headers, body)
    }
    return api<T>(path, {
      ...requestOptions,
      method,
      headers: { ...(requestOptions.headers as Record<string, string> | undefined), ...headers },
      anonymous: true
    })
  }
}

export async function rememberConversationEpochs(
  entries: Array<{ conversationId: string; epoch: number }>
): Promise<void> {
  await Promise.all(
    entries.map(async ({ conversationId, epoch }) => {
      if (!Number.isSafeInteger(epoch) || epoch < 0) return
      memoryCache.set(conversationId, { epoch })
      try {
        const [{ getKvStore }, { encryptValueAtRest }] = await Promise.all([
          import('@lib/storage/appKv'),
          import('@lib/keychainDb')
        ])
        await (
          await getKvStore()
        ).put({
          key: stateKey(conversationId),
          value: await encryptValueAtRest(JSON.stringify({ epoch }))
        })
      } catch {}
    })
  )
}

export function resetConversationAuthForTests(): void {
  memoryCache.clear()
  pending.clear()
  enrolledGroups.clear()
}

export const CONVERSATION_PROOF_WINDOW_SECONDS = PROOF_WINDOW_SECONDS
