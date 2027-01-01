// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { api } from '@lib/api'
import { getMyDeliveryToken, getMyGroupToken } from '@lib/groupPseudonyms'
import { bytesToBase64Url } from './base64url'
import { createLogger } from './logger'

const logger = createLogger('lib/privacyPass')

export const PP_SUITE = 'nyx-pp-token-v1'
const TOKEN_BYTES = 32
const PP_TOKEN_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_BATCH = 5
const MAX_BATCH = 10
const KV_KEY = 'nyx_pp_tokens'
const KV_KEY_SEND = 'nyx_pp_send_tokens'
const PP_MAILBOX_EPOCH_MS = 24 * 60 * 60 * 1000

export function privacyPassMailboxEpoch(nowMs: number = Date.now()): number {
  return Math.floor(nowMs / PP_MAILBOX_EPOCH_MS)
}

type PpScope = 'sync' | 'send'

function kvKeyFor(scope: PpScope): string {
  return scope === 'send' ? KV_KEY_SEND : KV_KEY
}

function memoryKey(scope: PpScope, conversationId: string): string {
  return `${scope}:${conversationId}`
}

interface StoredGrant {
  tokens: string[]
  expiresAt: number
  epoch?: number
}

const memory = new Map<string, StoredGrant>()
const inflight = new Map<string, Promise<void>>()
let stockLock: Promise<void> = Promise.resolve()

async function withStockLock<T>(operation: () => Promise<T>): Promise<T> {
  const previous = stockLock
  let release!: () => void
  stockLock = new Promise<void>((resolve) => {
    release = resolve
  })
  await previous
  try {
    return await operation()
  } finally {
    release()
  }
}

async function tokenCommitment(token: Uint8Array): Promise<Uint8Array> {
  const input = token.buffer.slice(
    token.byteOffset,
    token.byteOffset + token.byteLength
  ) as ArrayBuffer
  const digest = await crypto.subtle.digest('SHA-256', input)
  return new Uint8Array(digest)
}

async function loadStoredGrants(scope: PpScope): Promise<Record<string, StoredGrant>> {
  try {
    const [{ getKvStore }, { decryptValueAtRest }] = await Promise.all([
      import('@lib/storage/appKv'),
      import('@lib/keychainDb')
    ])
    const sealed = (await (await getKvStore()).get<Record<string, string>>(kvKeyFor(scope))) ?? {}
    const grants: Record<string, StoredGrant> = {}
    for (const [conversationId, value] of Object.entries(sealed)) {
      const plain = await decryptValueAtRest(value)
      if (!plain) continue
      const parsed = JSON.parse(plain) as StoredGrant
      if (Array.isArray(parsed.tokens) && typeof parsed.expiresAt === 'number')
        grants[conversationId] = parsed
    }
    return grants
  } catch {
    return {}
  }
}

async function saveStoredGrant(
  scope: PpScope,
  conversationId: string,
  grant: StoredGrant | null
): Promise<void> {
  try {
    const [{ getKvStore }, { encryptValueAtRest }] = await Promise.all([
      import('@lib/storage/appKv'),
      import('@lib/keychainDb')
    ])
    const key = kvKeyFor(scope)
    const sealed = (await (await getKvStore()).get<Record<string, string>>(key)) ?? {}
    if (grant && grant.tokens.length > 0) {
      sealed[conversationId] = await encryptValueAtRest(JSON.stringify(grant))
    } else {
      delete sealed[conversationId]
    }
    await (await getKvStore()).put({ key, value: sealed })
  } catch {}
}

function freshTokens(grant: StoredGrant | undefined): string[] {
  if (!grant || grant.expiresAt <= Date.now()) return []
  return grant.tokens
}

async function readGrant(scope: PpScope, conversationId: string): Promise<StoredGrant | undefined> {
  const key = memoryKey(scope, conversationId)
  if (!memory.has(key)) {
    const stored = await loadStoredGrants(scope)
    if (stored[conversationId]) memory.set(key, stored[conversationId]!)
  }
  return memory.get(key)
}

async function writeGrant(
  scope: PpScope,
  conversationId: string,
  grant: StoredGrant | null
): Promise<void> {
  const key = memoryKey(scope, conversationId)
  if (grant && grant.tokens.length > 0) memory.set(key, grant)
  else memory.delete(key)
  await saveStoredGrant(scope, conversationId, grant)
}

async function refreshGroupToken(conversationId: string, staleToken: string | undefined) {
  const current = getMyGroupToken(conversationId)
  // Rotation may already have applied its new token; resuming it from inside its
  // own mailbox proof request would wait on itself.
  if (current && current !== staleToken) return
  try {
    const { resumePendingGroupRotation } = await import('./groupEpochRotation')
    await resumePendingGroupRotation(conversationId)
  } catch {}
  if (getMyGroupToken(conversationId) && getMyGroupToken(conversationId) !== staleToken) return
  try {
    const [{ fetchConversationMetadata }, { useConversationStore }] = await Promise.all([
      import('./conversationAuth'),
      import('@store/conversation')
    ])
    const serverConv = await fetchConversationMetadata<{ encryptedMetadata?: string }>(
      conversationId
    )
    if (serverConv?.encryptedMetadata) {
      await useConversationStore.getState().updateConversation(conversationId, {
        encryptedMetadata: serverConv.encryptedMetadata
      })
    }
  } catch {}
}

async function issueOnce(
  conversationId: string,
  count: number,
  scope: PpScope,
  recipientTag?: string
): Promise<number> {
  const requestedGroupToken = getMyGroupToken(conversationId)
  let memberToken = getMyDeliveryToken(conversationId)
  if (!memberToken && scope === 'send') {
    try {
      const { deriveConversationToken } = await import('@lib/groupPseudonyms')
      memberToken = await deriveConversationToken(conversationId)
    } catch {}
  }
  if (!memberToken) return 0
  if (scope === 'sync' && !requestedGroupToken) return 0

  const batch = Math.min(Math.max(1, Math.floor(count)), MAX_BATCH)
  const handleSend = scope === 'send' && !!recipientTag
  const tokens = Array.from({ length: batch }, () =>
    crypto.getRandomValues(new Uint8Array(TOKEN_BYTES))
  )
  const commitments = await Promise.all(tokens.map(tokenCommitment))
  const issue = (groupToken: string | undefined) =>
    api<{ suite?: string; accepted?: number; epoch?: unknown }>('/api/groups/pp/issue', {
      method: 'POST',
      body: JSON.stringify({
        ...(groupToken ? { groupToken } : {}),
        memberToken,
        commitments: commitments.map((commitment) => bytesToBase64Url(commitment)),
        ...(scope === 'send' ? { scope: 'send' } : {}),
        ...(handleSend ? { recipientTag } : {})
      })
    })

  let issued
  try {
    issued = await issue(requestedGroupToken)
  } catch (error) {
    const apiError = error as { status?: number; message?: string }
    const message = String(apiError?.message ?? '')
    if (apiError?.status === 410 && message.includes('TOKEN_STALE')) {
      // The expired token is still inside the refresh grace; extend it before minting a send proof.
      await api('/api/groups/token/refresh', {
        method: 'POST',
        body: JSON.stringify({ token: memberToken }),
        anonymous: true
      })
      issued = await issue(requestedGroupToken)
    } else if (apiError?.status === 404 || message.includes('TOKEN_UNKNOWN')) {
      const { ensureConversationCredential } = await import('./conversationAuth')
      await ensureConversationCredential(conversationId)
      issued = await issue(requestedGroupToken)
    } else {
      if (apiError?.status !== 403 || !message.includes('GROUP_AUTH_REQUIRED')) {
        throw error
      }
      await refreshGroupToken(conversationId, requestedGroupToken)
      const refreshedGroupToken = getMyGroupToken(conversationId)
      if (!refreshedGroupToken || refreshedGroupToken === requestedGroupToken) throw error
      issued = await issue(refreshedGroupToken)
    }
  }
  if (issued?.suite !== PP_SUITE) throw new Error('PP_SUITE_MISMATCH')
  if (issued.accepted !== batch) throw new Error('PP_ISSUE_MALFORMED')
  const epoch = handleSend ? issued.epoch : undefined
  if (handleSend && (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0)) {
    throw new Error('PP_ISSUE_MALFORMED')
  }
  const grantId = recipientTag
    ? handleSendGrantId(conversationId, recipientTag, epoch as number)
    : conversationId

  const encoded = tokens.map((token) => bytesToBase64Url(token))
  await withStockLock(async () => {
    const existing = await readGrant(scope, grantId)
    const kept = freshTokens(existing)
    await writeGrant(scope, grantId, {
      tokens: [...kept, ...encoded],
      expiresAt: Date.now() + PP_TOKEN_TTL_MS,
      ...(typeof epoch === 'number' ? { epoch } : {})
    })
  })
  return encoded.length
}

export async function issuePrivacyPassTokens(
  conversationId: string,
  count = DEFAULT_BATCH
): Promise<number> {
  return await issueOnce(conversationId, count, 'sync')
}

function ensureIssued(scope: PpScope, conversationId: string): Promise<void> {
  const key = memoryKey(scope, conversationId)
  const active = inflight.get(key)
  if (active) return active

  const task = (async () => {
    const existing = freshTokens(await readGrant(scope, conversationId))
    if (existing.length > 0) return
    await issueOnce(conversationId, DEFAULT_BATCH, scope)
  })()
  const cleanup = () => {
    if (inflight.get(key) === task) inflight.delete(key)
  }
  task.then(cleanup, cleanup)
  inflight.set(key, task)
  return task
}

async function takeProof(scope: PpScope, conversationId: string): Promise<string | undefined> {
  const tokens = freshTokens(await readGrant(scope, conversationId))
  if (tokens.length > 0) return tokens[0]

  void ensureIssued(scope, conversationId).catch((error) =>
    logger.warn('[PP] Background issuance failed:', error)
  )
  return undefined
}

export async function takePrivacyPassProof(conversationId: string): Promise<string | undefined> {
  return takeProof('sync', conversationId)
}

async function ensureProof(scope: PpScope, conversationId: string): Promise<string | undefined> {
  const existing = freshTokens(await readGrant(scope, conversationId))
  if (existing.length > 0) return existing[0]

  try {
    await ensureIssued(scope, conversationId)
  } catch (error) {
    logger.warn('[PP] Synchronous issuance failed:', error)
    return undefined
  }
  return freshTokens(await readGrant(scope, conversationId))[0]
}

export async function ensurePrivacyPassProof(conversationId: string): Promise<string | undefined> {
  return ensureProof('sync', conversationId)
}

async function consumeProof(
  scope: PpScope,
  conversationId: string,
  proof: string | undefined
): Promise<void> {
  if (!proof) return
  await withStockLock(async () => {
    const grant = await readGrant(scope, conversationId)
    const remaining = freshTokens(grant).filter((token) => token !== proof)
    if (remaining.length === grant?.tokens.length && grant) return
    await writeGrant(scope, conversationId, {
      tokens: remaining,
      expiresAt:
        grant?.expiresAt && grant.expiresAt > Date.now()
          ? grant.expiresAt
          : Date.now() + PP_TOKEN_TTL_MS
    })
  })
}

export async function consumePrivacyPassProof(
  conversationId: string,
  proof: string | undefined
): Promise<void> {
  await consumeProof('sync', conversationId, proof)
}

async function dropTokens(scope: PpScope, conversationId: string): Promise<void> {
  await withStockLock(async () => {
    await writeGrant(scope, conversationId, null)
  })
}

export async function dropPrivacyPassTokens(conversationId: string): Promise<void> {
  await dropTokens('sync', conversationId)
}

export async function issuePrivacyPassSendTokens(
  conversationId: string,
  count = DEFAULT_BATCH
): Promise<number> {
  return await issueOnce(conversationId, count, 'send')
}

export async function takePrivacyPassSendProof(
  conversationId: string
): Promise<string | undefined> {
  return withStockLock(async () => {
    const grant = await readGrant('send', conversationId)
    const tokens = freshTokens(grant)
    if (tokens.length === 0) return undefined
    const [proof, ...remaining] = tokens
    await writeGrant('send', conversationId, {
      tokens: remaining,
      expiresAt:
        grant?.expiresAt && grant.expiresAt > Date.now()
          ? grant.expiresAt
          : Date.now() + PP_TOKEN_TTL_MS
    })
    return proof
  })
}

export function peekPrivacyPassSendProof(conversationId: string): string | undefined {
  const grant = memory.get(memoryKey('send', conversationId))
  return freshTokens(grant)[0]
}

export function prefetchPrivacyPassSendProof(conversationId: string): void {
  if (peekPrivacyPassSendProof(conversationId)) return
  void ensureIssued('send', conversationId).catch(() => {})
}

export async function ensurePrivacyPassSendProof(
  conversationId: string
): Promise<string | undefined> {
  return ensureProof('send', conversationId)
}

export async function consumePrivacyPassSendProof(
  conversationId: string,
  proof: string | undefined
): Promise<void> {
  await consumeProof('send', conversationId, proof)
}

export async function dropPrivacyPassSendTokens(conversationId: string): Promise<void> {
  await dropTokens('send', conversationId)
}

function handleSendGrantId(conversationId: string, recipientTag: string, epoch: number): string {
  return `${conversationId}:${recipientTag}:${epoch}`
}

async function readHandleGrant(
  conversationId: string,
  recipientTag: string
): Promise<{ grantId: string; grant: StoredGrant } | undefined> {
  const prefix = `${conversationId}:${recipientTag}:`
  const memKey = [...memory.keys()].find((key) => key.startsWith(`send:${prefix}`))
  if (memKey) {
    const grant = memory.get(memKey)
    if (grant) return { grantId: memKey.slice('send:'.length), grant }
  }
  const stored = await loadStoredGrants('send')
  const newest = Object.entries(stored)
    .filter(([id]) => id.startsWith(prefix))
    .sort(([, a], [, b]) => (b.epoch ?? 0) - (a.epoch ?? 0))[0]
  if (!newest) return undefined
  memory.set(memoryKey('send', newest[0]), newest[1])
  return { grantId: newest[0], grant: newest[1] }
}

export async function issuePrivacyPassSendTokensForTag(
  conversationId: string,
  recipientTag: string,
  count = DEFAULT_BATCH
): Promise<number> {
  return await issueOnce(conversationId, count, 'send', recipientTag)
}

export async function takePrivacyPassSendProofForTag(
  conversationId: string,
  recipientTag: string
): Promise<{ proof: string; epoch: number } | undefined> {
  return withStockLock(async () => {
    const found = await readHandleGrant(conversationId, recipientTag)
    const tokens = freshTokens(found?.grant)
    if (!found || tokens.length === 0) return undefined
    const [proof, ...remaining] = tokens
    if (!proof) return undefined
    const epoch = found.grant.epoch ?? privacyPassMailboxEpoch()
    await writeGrant('send', found.grantId, {
      tokens: remaining,
      expiresAt:
        found.grant.expiresAt > Date.now() ? found.grant.expiresAt : Date.now() + PP_TOKEN_TTL_MS,
      epoch
    })
    return { proof, epoch }
  })
}

export function prefetchPrivacyPassSendProofForTag(
  conversationId: string,
  recipientTag: string
): void {
  if (!recipientTag) return
  const key = `send:${conversationId}:${recipientTag}`
  if (inflight.has(key)) return
  const task = (async () => {
    const found = await readHandleGrant(conversationId, recipientTag)
    if (freshTokens(found?.grant).length > 0) return
    await issueOnce(conversationId, DEFAULT_BATCH, 'send', recipientTag)
  })().catch((error) => logger.warn('[PP] Mailbox send proof prefetch failed:', error))
  const cleanup = () => {
    if (inflight.get(key) === task) inflight.delete(key)
  }
  task.then(cleanup, cleanup)
  inflight.set(key, task)
}

export async function ensurePrivacyPassSendProofForTag(
  conversationId: string,
  recipientTag: string
): Promise<{ proof: string; epoch: number } | undefined> {
  let found = await readHandleGrant(conversationId, recipientTag)
  if (freshTokens(found?.grant).length === 0) {
    try {
      const key = `send:${conversationId}:${recipientTag}`
      const active = inflight.get(key)
      if (active) await active.catch(() => {})
      found = await readHandleGrant(conversationId, recipientTag)
      if (freshTokens(found?.grant).length === 0) {
        await issueOnce(conversationId, 1, 'send', recipientTag)
      }
      found = await readHandleGrant(conversationId, recipientTag)
    } catch (error) {
      logger.warn('[PP] Mailbox send proof issuance failed:', error)
      return undefined
    }
    found = await readHandleGrant(conversationId, recipientTag)
  }
  const proof = freshTokens(found?.grant)[0]
  return proof && found
    ? { proof, epoch: found.grant.epoch ?? privacyPassMailboxEpoch() }
    : undefined
}

export async function dropPrivacyPassSendTokensForTag(
  conversationId: string,
  recipientTag: string
): Promise<void> {
  const prefix = `${conversationId}:${recipientTag}:`
  const ids = new Set<string>()
  for (const key of memory.keys()) {
    if (key.startsWith(`send:${prefix}`)) ids.add(key.slice('send:'.length))
  }
  for (const id of Object.keys(await loadStoredGrants('send'))) {
    if (id.startsWith(prefix)) ids.add(id)
  }
  await withStockLock(async () => {
    for (const id of ids) await writeGrant('send', id, null)
  })
}

export function resetPrivacyPassForTests(): void {
  memory.clear()
  inflight.clear()
  stockLock = Promise.resolve()
}
