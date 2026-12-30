// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Opaque sealed-sender mailbox (docs/45 8C). Rows never carry an account,
// conversation or sender column; the server parses only the NYX-SS1 outer
// header and never opens the PQ seal.

import {
  SEALED_SENDER_KINDS,
  SealedSenderError,
  parseSealedSenderOuter,
  sealedSenderBase64UrlToBytes,
  sealedSenderBucket,
  sealedSenderBytesToBase64Url,
  type SealedSenderKind
} from '@nyx/shared'
import { hashGroupToken } from './groupTokens.js'

export const MAILBOX_MAX_ITEMS_PER_POST = 32
// Per-handle daily send quota; combines with the 30/min post limit and relay IP limit.
export const MAILBOX_POST_DAILY_QUOTA = { limit: 300, windowSeconds: 24 * 60 * 60 } as const
export const MAILBOX_MAX_TAGS_PER_PULL = 32
export const MAILBOX_MAX_ITEMS_PER_PULL = 200
export const MAILBOX_MAX_PULL_BYTES = 1024 * 1024
// Must cover the longest user timer (MAX_MESSAGE_TTL_SECONDS, 14 days).
export const MAILBOX_TTL_MS = 14 * 24 * 60 * 60 * 1000
const MAILBOX_TAG_RE = /^[A-Za-z0-9_-]{43}$/

export interface MailboxInputItem {
  recipientTag: string
  kind: string
  payload: string
}

export interface MailboxNormalizedItem {
  recipientTag: string
  kind: SealedSenderKind
  payload: string
}

export interface MailboxRow {
  seq: bigint | number | string
  recipientTag: string
  kind: string
  payload: string
  createdAtBucket: number
  expiresAt: Date
}

export interface MailboxDb {
  mailboxItem: {
    createMany(args: { data: Array<Record<string, unknown>> }): Promise<{ count: number }>
    findMany(args: {
      where: Record<string, unknown>
      orderBy?: Record<string, 'asc' | 'desc'> | Array<Record<string, 'asc' | 'desc'>>
      take?: number
    }): Promise<MailboxRow[]>
    deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>
  }
}

export type MailboxReject =
  | 'too_many_items'
  | 'empty_batch'
  | 'too_many_tags'
  | 'unknown_kind'
  | 'bad_tag'
  | 'payload_too_large'
  | 'payload_not_base64url'
  | 'header_mismatch'
  | 'stale_bucket'

export function isMailboxTag(value: unknown): value is string {
  return typeof value === 'string' && MAILBOX_TAG_RE.test(value)
}

export function validateMailboxPullTags(
  tags: readonly string[] | undefined
): { ok: true; tags: string[] } | { ok: false; reason: MailboxReject } {
  if (!Array.isArray(tags) || tags.length === 0) return { ok: false, reason: 'empty_batch' }
  if (tags.length > MAILBOX_MAX_TAGS_PER_PULL) return { ok: false, reason: 'too_many_tags' }
  if (tags.some((tag) => !isMailboxTag(tag))) return { ok: false, reason: 'bad_tag' }
  return { ok: true, tags: [...new Set(tags)] }
}

export function parseMailboxAfter(value: unknown): bigint | null {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null
    return BigInt(value)
  }
  if (typeof value !== 'string' || !/^\d{1,20}$/.test(value)) return null
  try {
    const seq = BigInt(value)
    return seq >= 0n ? seq : null
  } catch {
    return null
  }
}

function reject(reason: MailboxReject): { ok: false; reason: MailboxReject } {
  return { ok: false, reason }
}

export function validateMailboxPostItems(
  items: readonly MailboxInputItem[] | undefined,
  now: Date = new Date()
): { ok: true; items: MailboxNormalizedItem[] } | { ok: false; reason: MailboxReject } {
  if (!Array.isArray(items) || items.length === 0) return reject('empty_batch')
  if (items.length > MAILBOX_MAX_ITEMS_PER_POST) return reject('too_many_items')

  const currentBucket = sealedSenderBucket(now.getTime())
  const normalized: MailboxNormalizedItem[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object') return reject('bad_tag')
    if (!isMailboxTag(item.recipientTag)) return reject('bad_tag')
    if (
      typeof item.kind !== 'string' ||
      !SEALED_SENDER_KINDS.includes(item.kind as SealedSenderKind)
    ) {
      return reject('unknown_kind')
    }
    if (
      typeof item.payload !== 'string' ||
      item.payload.length === 0 ||
      !/^[A-Za-z0-9_-]+$/.test(item.payload)
    ) {
      return reject('payload_not_base64url')
    }

    let payloadBytes: Uint8Array
    try {
      payloadBytes = sealedSenderBase64UrlToBytes(item.payload)
    } catch {
      return reject('payload_not_base64url')
    }

    let envelope
    try {
      envelope = parseSealedSenderOuter(payloadBytes)
    } catch (error) {
      if (error instanceof SealedSenderError && error.code === 'SEALED_SENDER_OVERSIZED') {
        return reject('payload_too_large')
      }
      if (error instanceof SealedSenderError) return reject('header_mismatch')
      return reject('payload_not_base64url')
    }

    if (
      envelope.kind !== item.kind ||
      sealedSenderBytesToBase64Url(envelope.recipientHandle) !== item.recipientTag
    ) {
      return reject('header_mismatch')
    }
    if (envelope.bucket !== currentBucket) return reject('stale_bucket')
    normalized.push({
      recipientTag: item.recipientTag,
      kind: item.kind as SealedSenderKind,
      payload: item.payload
    })
  }
  return { ok: true, items: normalized }
}

export interface MailboxIdempotencyRedis {
  get(key: string): Promise<string | null>
  set(key: string, value: string, options: { NX: true; EX: number }): Promise<string | null>
  del(key: string): Promise<unknown>
}

export function mailboxIdempotencyKey(tags: readonly string[], key: string): string {
  const scope = hashGroupToken([...new Set(tags)].sort().join(':'))
  return `nyx:mailbox:idem:${scope}:${hashGroupToken(key)}`
}

export async function isMailboxIdempotentReplay(
  redis: Pick<MailboxIdempotencyRedis, 'get'>,
  tags: readonly string[],
  key: string
): Promise<boolean> {
  const existing = await redis.get(mailboxIdempotencyKey(tags, key)).catch(() => null)
  return existing !== null
}

// NX claims the key before the DB write so concurrent retries cannot both insert.
export async function claimMailboxIdempotency(
  redis: Pick<MailboxIdempotencyRedis, 'set'>,
  tags: readonly string[],
  key: string,
  ttlSeconds: number
): Promise<'claimed' | 'duplicate' | 'unavailable'> {
  try {
    const stored = await redis.set(mailboxIdempotencyKey(tags, key), '1', {
      NX: true,
      EX: ttlSeconds
    })
    return stored === 'OK' ? 'claimed' : 'duplicate'
  } catch {
    return 'unavailable'
  }
}

export async function releaseMailboxIdempotency(
  redis: Pick<MailboxIdempotencyRedis, 'del'>,
  tags: readonly string[],
  key: string
): Promise<void> {
  await redis.del(mailboxIdempotencyKey(tags, key)).catch(() => {})
}

export async function postMailboxItems(
  db: MailboxDb,
  input: {
    items: readonly MailboxNormalizedItem[]
    now?: Date
  }
): Promise<number> {
  const now = input.now ?? new Date()
  const expiresAt = new Date(now.getTime() + MAILBOX_TTL_MS)
  const createdAtBucket = sealedSenderBucket(now.getTime())
  if (input.items.length === 0) return 0

  // One statement per batch (≤32 items); no sender/recipient account columns.
  const result = await db.mailboxItem.createMany({
    data: input.items.map((item) => ({
      recipientTag: item.recipientTag,
      kind: item.kind,
      payload: item.payload,
      createdAtBucket,
      expiresAt
    }))
  })
  return result.count
}

export interface MailboxPull {
  items: MailboxRow[]
  nextCursor: string | null
  truncated: boolean
}

export async function pullMailboxItems(
  db: MailboxDb,
  input: {
    tags: readonly string[]
    after?: bigint | null
    limit?: number
    now?: Date
  }
): Promise<MailboxPull> {
  const now = input.now ?? new Date()
  const limit = Math.min(
    Math.max(1, input.limit ?? MAILBOX_MAX_ITEMS_PER_PULL),
    MAILBOX_MAX_ITEMS_PER_PULL
  )
  const tags = [...new Set(input.tags)]
  if (tags.length === 0) {
    return { items: [], nextCursor: input.after ? String(input.after) : null, truncated: false }
  }

  const rows = await db.mailboxItem.findMany({
    where: {
      recipientTag: { in: tags },
      expiresAt: { gt: now },
      ...(input.after ? { seq: { gt: input.after } } : {})
    },
    orderBy: { seq: 'asc' },
    take: limit + 1
  })
  const hasMore = rows.length > limit
  const pageRows = hasMore ? rows.slice(0, limit) : rows

  let bytes = 0
  const accepted: MailboxRow[] = []
  let truncated = false
  for (const item of pageRows) {
    bytes += Buffer.byteLength(item.payload, 'utf8')
    if (bytes > MAILBOX_MAX_PULL_BYTES) {
      truncated = true
      break
    }
    accepted.push(item)
  }
  const last = accepted[accepted.length - 1]
  const nextCursor = last ? String(last.seq) : input.after ? String(input.after) : null
  return {
    items: accepted,
    nextCursor,
    truncated: truncated || hasMore || accepted.length < pageRows.length
  }
}

export function normalizeMailboxRow(row: MailboxRow): {
  seq: string
  recipientTag: string
  kind: string
  payload: string
  createdAtBucket: number
} {
  return {
    seq: String(row.seq),
    recipientTag: row.recipientTag,
    kind: row.kind,
    payload: row.payload,
    createdAtBucket: Number(row.createdAtBucket)
  }
}
