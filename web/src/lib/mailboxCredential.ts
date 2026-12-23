// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Opaque mailbox delivery capabilities (docs/45 8D/8E). The client stores one
// token per own mailbox tag, sealed at rest; issuance and push binding go
// through OHTTP with no account cookie or member token.

import { getMyDeliveryToken, getMyGroupMailboxToken } from '@lib/groupPseudonyms'
import { deriveMailboxGrantToken, mailboxRequest, MailboxApiError } from './mailbox'

export { deriveMailboxGrantToken }

const CREDENTIALS_KEY = 'nyx_mailbox_credentials'
const PUSH_SUBSCRIPTION_KEY = 'nyx_mailbox_push_subscription'
const EXPIRY_GRACE_MS = 60_000
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/

export interface StoredMailboxCredential {
  conversationId: string
  tag: string
  token: string
  epoch: number
  expiresAt: number
}

export interface StoredPushSubscription {
  endpoint: string
  p256dh: string
  auth: string
}

type SealedMap = Record<string, string>

let cachedCredentials: Record<string, StoredMailboxCredential> | null = null

async function readSealed<T>(key: string): Promise<T | null> {
  try {
    const [{ getKvStore }, { decryptValueAtRest }] = await Promise.all([
      import('@lib/storage/appKv'),
      import('@lib/keychainDb')
    ])
    const stored = await (await getKvStore()).get<string>(key)
    if (!stored) return null
    const plain = await decryptValueAtRest(stored)
    return plain ? (JSON.parse(plain) as T) : null
  } catch {
    return null
  }
}

async function writeSealed(key: string, value: unknown | null): Promise<void> {
  try {
    const [{ getKvStore }, { encryptValueAtRest }] = await Promise.all([
      import('@lib/storage/appKv'),
      import('@lib/keychainDb')
    ])
    if (value === null) {
      await (await getKvStore()).delete(key)
      return
    }
    const sealed = await encryptValueAtRest(JSON.stringify(value))
    await (await getKvStore()).put({ key, value: sealed })
  } catch {}
}

async function loadCredentials(): Promise<Record<string, StoredMailboxCredential>> {
  if (cachedCredentials) return cachedCredentials
  const stored = await readSealed<SealedMap>(CREDENTIALS_KEY)
  const parsed: Record<string, StoredMailboxCredential> = {}
  if (stored) {
    for (const [entryKey, sealedValue] of Object.entries(stored)) {
      try {
        const { decryptValueAtRest } = await import('@lib/keychainDb')
        const plain = await decryptValueAtRest(sealedValue)
        if (!plain) continue
        const credential = JSON.parse(plain) as StoredMailboxCredential
        if (
          typeof credential.token === 'string' &&
          typeof credential.tag === 'string' &&
          typeof credential.expiresAt === 'number'
        ) {
          parsed[entryKey] = credential
        }
      } catch {}
    }
  }
  cachedCredentials = parsed
  return parsed
}

async function saveCredentials(
  credentials: Record<string, StoredMailboxCredential>
): Promise<void> {
  cachedCredentials = credentials
  try {
    const { encryptValueAtRest } = await import('@lib/keychainDb')
    const sealed: SealedMap = {}
    for (const [entryKey, credential] of Object.entries(credentials)) {
      sealed[entryKey] = await encryptValueAtRest(JSON.stringify(credential))
    }
    await writeSealed(CREDENTIALS_KEY, sealed)
  } catch {}
}

function entryKey(conversationId: string, tag: string): string {
  return `${conversationId}:${tag}`
}

export async function getMailboxMemberTokenForConversation(
  conversationId: string
): Promise<string | undefined> {
  const existing = getMyGroupMailboxToken(conversationId) ?? getMyDeliveryToken(conversationId)
  if (existing) return existing
  try {
    const { getMyDirectMailboxToken } = await import('./directMailbox')
    return await getMyDirectMailboxToken(conversationId)
  } catch {
    return undefined
  }
}

async function memberTokenFor(conversationId: string): Promise<string | undefined> {
  return getMailboxMemberTokenForConversation(conversationId)
}

async function issueCredential(
  conversationId: string,
  tag: string,
  attempt = 0
): Promise<StoredMailboxCredential | null> {
  const memberToken = await memberTokenFor(conversationId)
  if (!memberToken) return null
  const grantToken = await deriveMailboxGrantToken(memberToken)
  const pushSubscription = await readSealed<StoredPushSubscription>(PUSH_SUBSCRIPTION_KEY)
  try {
    const response = (await mailboxRequest('/api/mailbox/credential', {
      grantToken,
      tag,
      ...(pushSubscription ? { pushSubscription } : {})
    })) as {
      token?: unknown
      epoch?: unknown
      expiresAt?: unknown
      tag?: unknown
    }
    if (
      typeof response?.token !== 'string' ||
      !TOKEN_RE.test(response.token) ||
      typeof response.expiresAt !== 'string'
    ) {
      return null
    }
    const expiresAt = Date.parse(response.expiresAt)
    if (!Number.isFinite(expiresAt)) return null
    return {
      conversationId,
      tag,
      token: response.token,
      epoch: typeof response.epoch === 'number' ? response.epoch : 0,
      expiresAt
    }
  } catch (error) {
    const apiError = error as MailboxApiError
    if (
      attempt === 0 &&
      ((apiError.status === 404 && apiError.code === 'TOKEN_UNKNOWN') ||
        (apiError.status === 403 && apiError.code === 'MAILBOX_TAG_MISMATCH'))
    ) {
      const { renewMembershipGrant } = await import('./conversationAuth')
      if (await renewMembershipGrant(conversationId)) return issueCredential(conversationId, tag, 1)
    }
    return null
  }
}

export async function ensureMailboxCredential(
  conversationId: string,
  tag: string
): Promise<string | undefined> {
  const credentials = await loadCredentials()
  const key = entryKey(conversationId, tag)
  const existing = credentials[key]
  if (
    existing &&
    TOKEN_RE.test(existing.token) &&
    existing.expiresAt > Date.now() + EXPIRY_GRACE_MS
  ) {
    return existing.token
  }
  const issued = await issueCredential(conversationId, tag)
  if (!issued) return undefined
  const next = { ...(await loadCredentials()), [key]: issued }
  await saveCredentials(next)
  return issued.token
}

export async function dropMailboxCredential(conversationId: string, tag: string): Promise<void> {
  const credentials = { ...(await loadCredentials()) }
  const key = entryKey(conversationId, tag)
  if (!(key in credentials)) return
  delete credentials[key]
  await saveCredentials(credentials)
}

export async function dropAllMailboxCredentials(): Promise<void> {
  await saveCredentials({})
}

export async function syncMailboxPushCredentials(): Promise<void> {
  const credentials = await loadCredentials()
  const subscription = await readSealed<StoredPushSubscription>(PUSH_SUBSCRIPTION_KEY)
  for (const [key, credential] of Object.entries(credentials)) {
    try {
      await mailboxRequest('/api/mailbox/push', {
        tag: credential.tag,
        credential: credential.token,
        subscription: subscription ?? null
      })
    } catch (error) {
      const apiError = error as MailboxApiError
      if (apiError.status === 403 || apiError.status === 401) {
        const next = { ...(await loadCredentials()) }
        delete next[key]
        await saveCredentials(next)
      }
    }
  }
}

export async function setMailboxPushSubscription(
  subscription: StoredPushSubscription | null
): Promise<void> {
  await writeSealed(PUSH_SUBSCRIPTION_KEY, subscription)
  await syncMailboxPushCredentials()
}

export function resetMailboxCredentialsForTests(): void {
  cachedCredentials = null
}
