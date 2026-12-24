// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Opaque mailbox delivery capabilities (docs/45 8D/8E). The client stores one
// token per own mailbox tag, sealed at rest; issuance and push binding go
// through OHTTP with no account cookie or member token.

import { getMyDeliveryToken, getMyGroupMailboxToken } from '@lib/groupPseudonyms'
import {
  MAILBOX_HANDLE_RETENTION,
  mailboxHandleEpoch,
  mailboxRequest,
  MailboxApiError
} from './mailbox'
import { readSealedJson, writeSealedJson } from './storage/sealedKv'
import { getOrCreateMailboxGrantToken } from './mailboxGrantSecret'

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

function isRetainedCredential(credential: StoredMailboxCredential): boolean {
  const current = mailboxHandleEpoch()
  return (
    Number.isSafeInteger(credential.epoch) &&
    credential.epoch <= current &&
    credential.epoch > current - MAILBOX_HANDLE_RETENTION
  )
}

async function loadCredentials(): Promise<Record<string, StoredMailboxCredential>> {
  if (cachedCredentials) return cachedCredentials
  const stored = await readSealedJson<SealedMap>(CREDENTIALS_KEY)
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
          typeof credential.expiresAt === 'number' &&
          isRetainedCredential(credential)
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
  const pruned: Record<string, StoredMailboxCredential> = {}
  for (const [entryKey, credential] of Object.entries(credentials)) {
    if (isRetainedCredential(credential)) pruned[entryKey] = credential
  }
  cachedCredentials = pruned
  try {
    const { encryptValueAtRest } = await import('@lib/keychainDb')
    const sealed: SealedMap = {}
    for (const [entryKey, credential] of Object.entries(pruned)) {
      sealed[entryKey] = await encryptValueAtRest(JSON.stringify(credential))
    }
    await writeSealedJson(CREDENTIALS_KEY, sealed)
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
  const grantToken = await getOrCreateMailboxGrantToken(conversationId)
  const pushSubscription = await readSealedJson<StoredPushSubscription>(PUSH_SUBSCRIPTION_KEY)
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
    if (attempt === 0) {
      const tagMismatch = apiError.status === 403 && apiError.code === 'MAILBOX_TAG_MISMATCH'
      const unknownGrant = apiError.status === 404 && apiError.code === 'TOKEN_UNKNOWN'
      if (tagMismatch || unknownGrant) {
        const { renewMembershipGrant } = await import('./conversationAuth')
        // /grant would hand back the stale tag seed, so a mismatch must re-enroll the handle.
        const renewed = tagMismatch
          ? await renewMembershipGrant(conversationId, { forceReenroll: true })
          : await renewMembershipGrant(conversationId)
        if (renewed) return issueCredential(conversationId, tag, 1)
      }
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
  const subscription = await readSealedJson<StoredPushSubscription>(PUSH_SUBSCRIPTION_KEY)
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
  await writeSealedJson(PUSH_SUBSCRIPTION_KEY, subscription)
  await syncMailboxPushCredentials()
}

export function resetMailboxCredentialsForTests(): void {
  cachedCredentials = null
}
