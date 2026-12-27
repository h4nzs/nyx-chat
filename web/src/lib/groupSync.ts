// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { Conversation } from '@nyx/shared'
import { getApiBaseUrl } from '@lib/api'
import { CLIENT_VERSION_HEADER, CLIENT_VERSION_VALUE } from '@lib/clientVersion'
import { ohttpFetch, ohttpServerAvailable } from '@lib/ohttpClient'
import {
  consumePrivacyPassProof,
  dropPrivacyPassTokens,
  ensurePrivacyPassProof,
  takePrivacyPassProof
} from '@lib/privacyPass'
import { createLogger } from './logger'

const logger = createLogger('lib/groupSync')

export interface GroupSyncMembership {
  index: number
  status: 'ok' | 'refresh' | 'stale'
  conversationId: string
  epoch: number
  expiresAt: string
}

export interface GroupSyncResponse {
  conversations: Conversation[]
  memberships: GroupSyncMembership[]
  unknown?: number
  truncated?: boolean
}

export const MAX_SYNC_TOKENS = 200

let nextBatchCursor = 0

function warnIfTruncated(response: GroupSyncResponse): void {
  if (response.truncated) {
    logger.warn(
      '[GroupSync] Some tokens are not synced yet; the failed batch goes first on the next sync.'
    )
  }
}

export interface GroupSyncOptions {
  conversationId?: string
  proofByToken?: Record<string, string>
}

function parseSyncBody(bytes: Uint8Array): GroupSyncResponse {
  return JSON.parse(new TextDecoder().decode(bytes)) as GroupSyncResponse
}

async function anonymousPost<T>(path: string, body: string): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [CLIENT_VERSION_HEADER]: CLIENT_VERSION_VALUE
    },
    body,
    credentials: 'omit',
    signal: AbortSignal.timeout(30_000)
  })
  const text = await response.text()
  let parsed: unknown = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = null
  }
  if (!response.ok) {
    const message = (parsed as { error?: string } | null)?.error
    throw new Error(message ?? `HTTP ${response.status}`)
  }
  return parsed as T
}

async function refreshDueMemberships(
  tokens: string[],
  memberships: GroupSyncMembership[]
): Promise<void> {
  const due = memberships.filter(
    (membership) => membership.status === 'refresh' && typeof tokens[membership.index] === 'string'
  )
  await Promise.all(
    due.map(async (membership) => {
      const token = tokens[membership.index]!
      await anonymousPost('/api/groups/token/refresh', JSON.stringify({ token })).catch((error) => {
        logger.warn('[GroupSync] Member token refresh failed:', error)
      })
    })
  )
}

function isProofRequired(error: unknown): boolean {
  return error instanceof Error && error.message.includes('PP_PROOF_REQUIRED')
}

async function syncOnce(
  tokens: string[],
  conversationId: string | undefined,
  proof: string | undefined
): Promise<GroupSyncResponse> {
  const body = JSON.stringify({ tokens, ...(proof ? { proofs: [proof] } : {}) })

  if (await ohttpServerAvailable()) {
    let result: Awaited<ReturnType<typeof ohttpFetch>>
    try {
      result = await ohttpFetch('/api/groups/sync', {
        method: 'POST',
        headers: [['content-type', 'application/json']],
        body: new TextEncoder().encode(body),
        withToken: false
      })
    } catch (error) {
      logger.warn('[OHTTP] Sync failed inside the envelope:', error)
      throw error
    }
    if (result.status >= 200 && result.status < 300) {
      if (conversationId) await consumePrivacyPassProof(conversationId, proof)
      const parsed = parseSyncBody(result.body)
      warnIfTruncated(parsed)
      await refreshDueMemberships(tokens, parsed.memberships ?? [])
      return parsed
    }
    if (result.status === 403 && conversationId) {
      const text = new TextDecoder().decode(result.body)
      if (text.includes('PP_PROOF_REQUIRED')) {
        await dropPrivacyPassTokens(conversationId)
        throw new Error('PP_PROOF_REQUIRED')
      }
    }
    logger.warn(`[OHTTP] Sync answered HTTP ${result.status}`)
    throw new Error(`GROUP_SYNC_OHTTP_${result.status}`)
  }

  const response = await anonymousPost<GroupSyncResponse>('/api/groups/sync', body)
  warnIfTruncated(response)
  if (conversationId) await consumePrivacyPassProof(conversationId, proof)
  await refreshDueMemberships(tokens, response.memberships ?? [])
  return response
}

async function syncBatch(tokens: string[], conversationId?: string): Promise<GroupSyncResponse> {
  const proof = conversationId
    ? await takePrivacyPassProof(conversationId).catch((error) => {
        logger.warn('[PP] Privacy Pass proof is not available:', error)
        return undefined
      })
    : undefined

  try {
    return await syncOnce(tokens, conversationId, proof)
  } catch (error) {
    if (!conversationId || !isProofRequired(error)) throw error

    await dropPrivacyPassTokens(conversationId)
    const fresh = await ensurePrivacyPassProof(conversationId)
    if (!fresh) throw error
    return await syncOnce(tokens, conversationId, fresh)
  }
}

function proofConversationFor(tokens: string[], options: GroupSyncOptions): string | undefined {
  if (options.proofByToken) {
    for (const token of tokens) {
      const conversationId = options.proofByToken[token]
      if (conversationId) return conversationId
    }
  }
  return options.conversationId
}

export async function syncGroupMemberships(
  tokens: string[],
  options: GroupSyncOptions = {}
): Promise<GroupSyncResponse> {
  if (tokens.length <= MAX_SYNC_TOKENS) {
    return syncBatch(tokens, proofConversationFor(tokens, options))
  }

  const totalBatches = Math.ceil(tokens.length / MAX_SYNC_TOKENS)
  const merged: GroupSyncResponse = {
    conversations: [],
    memberships: [],
    unknown: 0,
    truncated: false
  }
  const seenConversations = new Set<string>()
  let processed = 0
  let lastError: unknown = null

  for (let step = 0; step < totalBatches; step += 1) {
    const batchIndex = (nextBatchCursor + step) % totalBatches
    const offset = batchIndex * MAX_SYNC_TOKENS
    const batch = tokens.slice(offset, offset + MAX_SYNC_TOKENS)
    try {
      const response = await syncBatch(batch, proofConversationFor(batch, options))
      for (const conversation of response.conversations ?? []) {
        if (seenConversations.has(conversation.id)) continue
        seenConversations.add(conversation.id)
        merged.conversations.push(conversation)
      }
      for (const membership of response.memberships ?? []) {
        merged.memberships.push({ ...membership, index: membership.index + offset })
      }
      merged.unknown = (merged.unknown ?? 0) + (response.unknown ?? 0)
      processed += 1
    } catch (error) {
      nextBatchCursor = batchIndex
      merged.truncated = true
      lastError = error
      logger.warn(`[GroupSync] Batch ${batchIndex + 1}/${totalBatches} failed:`, error)
      break
    }
  }

  if (processed === totalBatches) nextBatchCursor = 0
  else if (processed === 0) throw lastError ?? new Error('Group sync failed')
  else warnIfTruncated(merged)
  merged.memberships.sort((a, b) => a.index - b.index)
  return merged
}
