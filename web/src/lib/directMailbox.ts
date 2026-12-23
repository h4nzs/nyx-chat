// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Direct 1:1 mailbox tokens come from the initial session seed both peers know.
// The server never derives them from conversationId+userId or membership rows.

import { authFetch } from './api'
import { base64UrlToBytes, bytesToBase64Url } from './base64url'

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

async function readSealedSeeds(): Promise<Record<string, string>> {
  try {
    const [{ getKvStore }, { decryptValueAtRest }] = await Promise.all([
      import('@lib/storage/appKv'),
      import('@lib/keychainDb')
    ])
    const sealed = (await (await getKvStore()).get<Record<string, string>>(SEEDS_KEY)) ?? {}
    const seeds: Record<string, string> = {}
    for (const [conversationId, value] of Object.entries(sealed)) {
      const plain = await decryptValueAtRest(value)
      if (typeof plain === 'string' && plain.length > 0) seeds[conversationId] = plain
    }
    return seeds
  } catch {
    return {}
  }
}

async function writeSealedSeed(conversationId: string, encodedSeed: string): Promise<void> {
  try {
    const [{ getKvStore }, { encryptValueAtRest }] = await Promise.all([
      import('@lib/storage/appKv'),
      import('@lib/keychainDb')
    ])
    const existing = (await (await getKvStore()).get<Record<string, string>>(SEEDS_KEY)) ?? {}
    existing[conversationId] = await encryptValueAtRest(encodedSeed)
    await (await getKvStore()).put({ key: SEEDS_KEY, value: existing })
  } catch {}
}

export async function storeDirectMailboxSeed(
  conversationId: string,
  seed: Uint8Array
): Promise<void> {
  const copy = new Uint8Array(seed)
  memorySeeds.set(conversationId, copy)
  await writeSealedSeed(conversationId, bytesToBase64Url(copy))
}

export async function loadDirectMailboxSeed(
  conversationId: string
): Promise<Uint8Array | undefined> {
  const cached = memorySeeds.get(conversationId)
  if (cached) return cached
  const stored = await readSealedSeeds()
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

async function readSealedOverrides(): Promise<Record<string, string>> {
  try {
    const [{ getKvStore }, { decryptValueAtRest }] = await Promise.all([
      import('@lib/storage/appKv'),
      import('@lib/keychainDb')
    ])
    const sealed = (await (await getKvStore()).get<Record<string, string>>(OVERRIDES_KEY)) ?? {}
    const overrides: Record<string, string> = {}
    for (const [conversationId, value] of Object.entries(sealed)) {
      const plain = await decryptValueAtRest(value)
      if (plain) overrides[conversationId] = plain
    }
    return overrides
  } catch {
    return {}
  }
}

async function writeSealedOverrides(overrides: Record<string, string>): Promise<void> {
  try {
    const [{ getKvStore }, { encryptValueAtRest }] = await Promise.all([
      import('@lib/storage/appKv'),
      import('@lib/keychainDb')
    ])
    const sealed: Record<string, string> = {}
    for (const [conversationId, token] of Object.entries(overrides)) {
      sealed[conversationId] = await encryptValueAtRest(token)
    }
    await (await getKvStore()).put({ key: OVERRIDES_KEY, value: sealed })
  } catch {}
}

// Blocking a peer rotates our own receive handle for that direct chat; the
// blocked peer never learns the new token, so old sends stop reaching us.
export async function rotateMyDirectMailboxToken(conversationId: string): Promise<string> {
  const token = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)))
  memoryOverrides.set(conversationId, token)
  const stored = await readSealedOverrides()
  stored[conversationId] = token
  await writeSealedOverrides(stored)
  return token
}

export async function clearMyDirectMailboxTokenOverride(conversationId: string): Promise<void> {
  memoryOverrides.delete(conversationId)
  const stored = await readSealedOverrides()
  if (!(conversationId in stored)) return
  delete stored[conversationId]
  await writeSealedOverrides(stored)
}

export async function getMyDirectMailboxToken(conversationId: string): Promise<string | undefined> {
  if (!memoryOverrides.has(conversationId)) {
    const stored = await readSealedOverrides()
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
