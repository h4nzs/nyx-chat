// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Direct 1:1 mailbox tokens come from the initial session seed both peers know.
// The server never derives them from conversationId+userId or membership rows.

import { authFetch } from './api'
import { base64UrlToBytes, bytesToBase64Url } from './base64url'
import { readSealedStringMap, writeSealedStringMap } from './storage/sealedKv'
import { createLogger } from './logger'

const logger = createLogger('lib/directMailbox')

const SEEDS_KEY = 'nyx_direct_mailbox_seeds_v1'
const OVERRIDES_KEY = 'nyx_direct_mailbox_override_v1'
const TOKEN_DOMAIN = 'nyx-direct-mailbox-v1'
const memorySeeds = new Map<string, Uint8Array>()
const memoryOverrides = new Map<string, string>()

async function hmacBase64Url(key: Uint8Array, message: string): Promise<string> {
  const rawKey = key.buffer.slice(key.byteOffset, key.byteOffset + key.byteLength) as ArrayBuffer
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    rawKey,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(message))
  return bytesToBase64Url(new Uint8Array(signature))
}

export async function deriveDirectMailboxToken(seed: Uint8Array, userId: string): Promise<string> {
  return hmacBase64Url(seed, `${TOKEN_DOMAIN}:${userId}`)
}

export async function deriveDirectMailboxTokenMap(
  seed: Uint8Array,
  userIds: readonly string[]
): Promise<Record<string, string>> {
  const map: Record<string, string> = {}
  for (const userId of new Set(userIds)) {
    map[userId] = await deriveDirectMailboxToken(seed, userId)
  }
  return map
}

export async function storeDirectMailboxSeed(
  conversationId: string,
  seed: Uint8Array
): Promise<void> {
  const copy = new Uint8Array(seed)
  memorySeeds.set(conversationId, copy)
  const stored = await readSealedStringMap(SEEDS_KEY)
  stored[conversationId] = bytesToBase64Url(copy)
  await writeSealedStringMap(SEEDS_KEY, stored)
}

export async function loadDirectMailboxSeed(
  conversationId: string
): Promise<Uint8Array | undefined> {
  const cached = memorySeeds.get(conversationId)
  if (cached) return cached
  const stored = await readSealedStringMap(SEEDS_KEY)
  const encoded = stored[conversationId]
  if (!encoded) return undefined
  try {
    const seed = base64UrlToBytes(encoded)
    if (seed.length === 0) return undefined
    memorySeeds.set(conversationId, seed)
    return seed
  } catch {
    return undefined
  }
}

async function fetchDirectMailboxSeed(conversationId: string): Promise<Uint8Array | undefined> {
  const deviceId = typeof localStorage === 'undefined' ? null : localStorage.getItem('deviceId')
  if (!deviceId) return undefined
  try {
    const rows = await authFetch<Array<{ encryptedKey?: unknown }>>(
      `/api/session-keys/${encodeURIComponent(conversationId)}/devices/${encodeURIComponent(deviceId)}`
    )
    if (!Array.isArray(rows) || rows.length === 0) return undefined
    const { useAuthStore } = await import('@store/auth')
    const { openSealedForDevice } = await import('./pqBoxSeal')
    const { privateKey } = await useAuthStore.getState().getPqEncryptionKeyPair()
    for (const row of rows) {
      if (typeof row?.encryptedKey !== 'string') continue
      try {
        const opened = await openSealedForDevice(base64UrlToBytes(row.encryptedKey), privateKey)
        if (opened.length >= 32) {
          const seed = new Uint8Array(opened.subarray(0, 32))
          await storeDirectMailboxSeed(conversationId, seed)
          return seed
        }
      } catch {}
    }
  } catch {}
  return undefined
}

export async function getDirectMailboxToken(
  conversationId: string,
  userId: string
): Promise<string | undefined> {
  const seed =
    (await loadDirectMailboxSeed(conversationId)) ?? (await fetchDirectMailboxSeed(conversationId))
  if (!seed) return undefined
  return deriveDirectMailboxToken(seed, userId)
}

async function syncDirectMailboxHandle(conversationId: string, token: string): Promise<void> {
  const { deriveConversationToken } = await import('./groupPseudonyms')
  const { getOrCreateMailboxGrantToken } = await import('./mailboxGrantSecret')
  const { deriveMailboxTagSeed } = await import('./mailbox')
  const conversationToken = await deriveConversationToken(conversationId)
  const grantToken = await getOrCreateMailboxGrantToken(conversationId)
  const mailboxTagToken = await deriveMailboxTagSeed(token)
  await authFetch(`/api/conversations/${encodeURIComponent(conversationId)}/membership-token`, {
    method: 'POST',
    body: JSON.stringify({
      token: conversationToken,
      mailboxGrantToken: grantToken,
      mailboxTagToken
    })
  })
}

async function sendDirectMailboxHandleCover(
  conversationId: string,
  targetUserId: string,
  token: string | null
): Promise<void> {
  const { buildSealedItemForUser, postOpaqueMailbox } = await import('./mailboxDelivery')
  const item = await buildSealedItemForUser(
    conversationId,
    targetUserId,
    'COVER',
    JSON.stringify({ v: 1, mailboxHandle: { token } })
  )
  if (!item) throw new Error('MAILBOX_HANDLE_TARGET_UNAVAILABLE')
  const result = await postOpaqueMailbox(conversationId, [item])
  if (!result.duplicate && Number(result.written ?? 0) < 1) {
    throw new Error('MAILBOX_PARTIAL_WRITE')
  }
}

// Blocking a peer rotates our own receive handle for that direct chat; the
// blocked peer never learns the new token, so old sends stop reaching us.
// On unblock the fresh handle is sent to the peer as a sealed COVER notice.
export async function rotateMyDirectMailboxToken(
  conversationId: string,
  notifyUserId?: string
): Promise<string> {
  const token = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)))
  const storedOverrides = await readSealedStringMap(OVERRIDES_KEY)
  const previous = memoryOverrides.get(conversationId) ?? storedOverrides[conversationId]
  if (notifyUserId) await sendDirectMailboxHandleCover(conversationId, notifyUserId, token)
  memoryOverrides.set(conversationId, token)
  storedOverrides[conversationId] = token
  await writeSealedStringMap(OVERRIDES_KEY, storedOverrides)
  try {
    await syncDirectMailboxHandle(conversationId, token)
  } catch (error) {
    if (previous) memoryOverrides.set(conversationId, previous)
    else memoryOverrides.delete(conversationId)
    const restored = await readSealedStringMap(OVERRIDES_KEY)
    if (previous) restored[conversationId] = previous
    else delete restored[conversationId]
    await writeSealedStringMap(OVERRIDES_KEY, restored)
    if (notifyUserId) {
      await sendDirectMailboxHandleCover(conversationId, notifyUserId, previous ?? null).catch(
        (rollbackError) =>
          logger.warn('[Mailbox] Direct handle rollback notice failed:', rollbackError)
      )
    }
    throw error
  }
  return token
}

export async function getMyDirectMailboxToken(conversationId: string): Promise<string | undefined> {
  if (!memoryOverrides.has(conversationId)) {
    const stored = await readSealedStringMap(OVERRIDES_KEY)
    if (stored[conversationId]) memoryOverrides.set(conversationId, stored[conversationId]!)
  }
  const override = memoryOverrides.get(conversationId)
  if (override) return override
  const { useAuthStore } = await import('@store/auth')
  const userId = useAuthStore.getState().user?.id
  if (!userId) return undefined
  return getDirectMailboxToken(conversationId, userId)
}

export function resetDirectMailboxForTests(): void {
  memorySeeds.clear()
  memoryOverrides.clear()
}
