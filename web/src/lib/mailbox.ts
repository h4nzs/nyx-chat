// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Opaque sealed-sender mailbox client (docs/45 8C). Requests carry only tags
// and NYX-SS1 payloads. OHTTP is fail-closed: when OHTTP is enabled, a failed
// gateway/config/request never falls back to a direct API retry.

import type { SealedSenderKind } from '@nyx/shared'
import { getApiBaseUrl } from '@lib/api'
import { CLIENT_VERSION_HEADER, CLIENT_VERSION_VALUE } from './clientVersion'
import { ohttpEnabled, ohttpFetch, ohttpServerAvailable } from './ohttpClient'

// Tag = HMAC(grantToken, label:epoch): rotates daily and the server never sees a member id.
export const MAILBOX_TAG_LABEL = 'nyx-mailbox-v2'
export const MAILBOX_GRANT_DOMAIN = 'nyx-mailbox-grant-v1'
export const MAILBOX_HANDLE_EPOCH_MS = 24 * 60 * 60 * 1000
export const MAILBOX_HANDLE_RETENTION = 3
export const MAILBOX_MAX_ITEMS_PER_POST = 32
// Leave room for the JSON wrapper and proof under the 1 MiB OHTTP/Express cap.
export const MAILBOX_MAX_POST_BODY_BUDGET_BYTES = 700 * 1024
export const MAILBOX_MAX_TAGS_PER_PULL = 32
export const MAILBOX_MAX_ITEMS_PER_PULL = 200
const TAG_RE = /^[A-Za-z0-9_-]{43}$/

export interface MailboxPostItem {
  recipientTag: string
  kind: SealedSenderKind
  payload: string
}

export interface MailboxPostOptions {
  ppProof: string
  ppTag?: string
  ppEpoch?: number
  idempotencyKey?: string
  /** Whisper: skip the notification wake-up, keep the realtime wake. */
  silent?: boolean
}

export interface MailboxPostResult {
  written: number
  duplicate?: boolean
}

export interface MailboxPulledItem {
  seq: string
  recipientTag: string
  kind: string
  payload: string
  createdAtBucket: number
}

export interface MailboxPullPage {
  items: MailboxPulledItem[]
  nextCursor: string | null
  truncated: boolean
}

export class MailboxApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly reason?: string
  ) {
    super(reason ? `${code}:${reason}` : code)
    this.name = 'MailboxApiError'
  }
}

export function chunkMailboxItemsForPost<T extends { payload: string }>(
  items: readonly T[]
): T[][] {
  const chunks: T[][] = []
  let current: T[] = []
  let currentBytes = 0
  const encoder = new TextEncoder()
  for (const item of items) {
    const itemBytes = encoder.encode(JSON.stringify(item)).length + 2
    if (
      current.length > 0 &&
      (current.length >= MAILBOX_MAX_ITEMS_PER_POST ||
        currentBytes + itemBytes > MAILBOX_MAX_POST_BODY_BUDGET_BYTES)
    ) {
      chunks.push(current)
      current = []
      currentBytes = 0
    }
    current.push(item)
    currentBytes += itemBytes
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

export function mailboxHandleEpoch(nowMs: number = Date.now()): number {
  return Math.floor(nowMs / MAILBOX_HANDLE_EPOCH_MS)
}

export function mailboxHandleEpochs(nowMs: number = Date.now()): number[] {
  const current = mailboxHandleEpoch(nowMs)
  return Array.from({ length: MAILBOX_HANDLE_RETENTION }, (_, i) => current - i)
}

async function hmacBase64Url(keyMaterial: string, message: string): Promise<string> {
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(keyMaterial),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(message))
  return bytesToBase64Url(new Uint8Array(signature))
}

export async function deriveMailboxTagSeed(memberToken: string): Promise<string> {
  return hmacBase64Url(memberToken, MAILBOX_GRANT_DOMAIN)
}

export async function deriveMailboxTagFromSeed(
  grantToken: string,
  epoch: number = mailboxHandleEpoch()
): Promise<string> {
  return hmacBase64Url(grantToken, `${MAILBOX_TAG_LABEL}:${epoch}`)
}

export async function deriveMailboxTag(
  memberToken: string | undefined | null,
  epoch: number = mailboxHandleEpoch()
): Promise<string | undefined> {
  if (!memberToken) return undefined
  const grantToken = await deriveMailboxTagSeed(memberToken)
  return deriveMailboxTagFromSeed(grantToken, epoch)
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function decodeError(status: number, body: Uint8Array): MailboxApiError {
  let parsed: unknown = null
  try {
    const text = new TextDecoder().decode(body)
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = null
  }
  const record = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  const code = typeof record?.error === 'string' ? record.error : `HTTP_${status}`
  const reason = typeof record?.reason === 'string' ? record.reason : undefined
  return new MailboxApiError(status, code, reason)
}

async function directPost(
  path: string,
  body: string
): Promise<{ status: number; body: Uint8Array }> {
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
  return { status: response.status, body: new Uint8Array(await response.arrayBuffer()) }
}

export async function mailboxRequest(path: string, payload: unknown): Promise<unknown> {
  return mailboxPost(path, payload)
}

async function mailboxPost(path: string, payload: unknown): Promise<unknown> {
  const body = JSON.stringify(payload)
  let result: { status: number; body: Uint8Array }
  if (ohttpEnabled()) {
    // Fail closed: never retry the sealed request directly when OHTTP fails.
    await ohttpServerAvailable()
    result = await ohttpFetch(path, {
      method: 'POST',
      headers: [['content-type', 'application/json']],
      body: new TextEncoder().encode(body),
      withToken: false
    })
  } else {
    result = await directPost(path, body)
  }
  if (result.status < 200 || result.status >= 300) throw decodeError(result.status, result.body)
  const text = new TextDecoder().decode(result.body)
  try {
    return text ? JSON.parse(text) : {}
  } catch {
    throw new MailboxApiError(result.status, 'MAILBOX_BAD_RESPONSE')
  }
}

export async function postMailboxItems(
  items: readonly MailboxPostItem[],
  options: MailboxPostOptions
): Promise<MailboxPostResult> {
  if (items.length === 0 || items.length > MAILBOX_MAX_ITEMS_PER_POST) {
    throw new MailboxApiError(400, 'MAILBOX_REJECTED', 'too_many_items')
  }
  for (const item of items) {
    if (!TAG_RE.test(item.recipientTag)) {
      throw new MailboxApiError(400, 'MAILBOX_REJECTED', 'bad_tag')
    }
  }
  const response = await mailboxPost('/api/mailbox/post', {
    items: items.map((item) => ({
      recipientTag: item.recipientTag,
      kind: item.kind,
      payload: item.payload
    })),
    ppProof: options.ppProof,
    ...(options.ppTag ? { ppTag: options.ppTag } : {}),
    ...(options.ppEpoch !== undefined ? { ppEpoch: options.ppEpoch } : {}),
    ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(options.silent ? { silent: true } : {})
  })
  const record = response as { written?: unknown; duplicate?: unknown }
  return {
    written: Number(record?.written ?? 0),
    ...(record?.duplicate === true ? { duplicate: true } : {})
  }
}

export interface MailboxPullCredential {
  tag: string
  credential: string
  grantToken: string
}

export async function pullMailboxItems(
  tags: readonly string[],
  options: {
    credentials: readonly MailboxPullCredential[]
    after?: string
    limit?: number
  }
): Promise<MailboxPullPage> {
  const unique = [...new Set(tags)]
  if (unique.length === 0 || unique.length > MAILBOX_MAX_TAGS_PER_PULL) {
    throw new MailboxApiError(
      400,
      'MAILBOX_REJECTED',
      unique.length === 0 ? 'empty_batch' : 'too_many_tags'
    )
  }
  if (options.credentials.length === 0) {
    throw new MailboxApiError(403, 'MAILBOX_CREDENTIAL_REQUIRED')
  }
  const response = await mailboxPost('/api/mailbox/pull', {
    tags: unique,
    credentials: options.credentials,
    ...(options.after ? { after: options.after } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {})
  })
  const record = response as {
    items?: unknown
    nextCursor?: unknown
    truncated?: unknown
  }
  return {
    items: Array.isArray(record?.items) ? (record.items as MailboxPulledItem[]) : [],
    nextCursor: typeof record?.nextCursor === 'string' ? record.nextCursor : null,
    truncated: record?.truncated === true
  }
}
