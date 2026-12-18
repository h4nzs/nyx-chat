// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

export const MAILBOX_KINDS = ['KEY_REQUEST', 'KEY_ENVELOPE', 'META', 'COVER'] as const
export type MailboxKind = (typeof MAILBOX_KINDS)[number]

export const MAILBOX_MAX_ITEMS_PER_POST = 32
export const MAILBOX_MAX_ITEMS_PER_PULL = 200
export const MAILBOX_MAX_PAYLOAD_BYTES = 8 * 1024
export const MAILBOX_MAX_PULL_BYTES = 256 * 1024
export const MAILBOX_TTL_MS = 7 * 24 * 60 * 60 * 1000
const TAG_RE = /^[A-Za-z0-9_-]{43}$/

export interface MailboxInputItem {
  kind: string
  tag?: string
  payload: string
}

export interface MailboxRow {
  id: string
  conversationId: string
  epoch: number
  kind: string
  tag: string | null
  payload: string
  createdAt: Date
  expiresAt: Date
}

export interface MailboxDb {
  groupMailboxItem: {
    createMany(args: { data: Array<Record<string, unknown>> }): Promise<{ count: number }>
    findMany(args: {
      where: Record<string, unknown>
      orderBy?: Record<string, 'asc' | 'desc'> | Array<Record<string, 'asc' | 'desc'>>
      take?: number
    }): Promise<MailboxRow[]>
    deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>
  }
}

export interface MailboxCursor {
  createdAt: Date
  id?: string
}

export function formatMailboxCursor(row: Pick<MailboxRow, 'id' | 'createdAt'>): string {
  return `${new Date(row.createdAt).toISOString()}|${row.id}`
}

export function parseMailboxCursor(value: string): MailboxCursor | null {
  const separator = value.indexOf('|')
  const rawDate = separator === -1 ? value : value.slice(0, separator)
  const id = separator === -1 ? undefined : value.slice(separator + 1)
  if (separator !== -1 && !id) return null
  const createdAt = new Date(rawDate)
  if (Number.isNaN(createdAt.getTime())) return null
  return { createdAt, id }
}

export type MailboxReject =
  | 'too_many_items'
  | 'unknown_kind'
  | 'bad_tag'
  | 'payload_too_large'
  | 'payload_not_base64url'

export function validateMailboxItems(
  items: readonly MailboxInputItem[]
):
  | { ok: true; items: Array<{ kind: MailboxKind; tag: string | null; payload: string }> }
  | { ok: false; reason: MailboxReject } {
  if (items.length === 0 || items.length > MAILBOX_MAX_ITEMS_PER_POST) {
    return { ok: false, reason: 'too_many_items' }
  }

  const normalized: Array<{ kind: MailboxKind; tag: string | null; payload: string }> = []
  for (const item of items) {
    if (!MAILBOX_KINDS.includes(item.kind as MailboxKind))
      return { ok: false, reason: 'unknown_kind' }
    // Every kind except COVER is addressed to one member and must carry its tag.
    if (item.kind !== 'COVER' && item.tag === undefined) return { ok: false, reason: 'bad_tag' }
    if (item.tag !== undefined && !TAG_RE.test(item.tag)) return { ok: false, reason: 'bad_tag' }
    if (!/^[A-Za-z0-9_-]+$/.test(item.payload))
      return { ok: false, reason: 'payload_not_base64url' }
    const bytes = Math.floor((item.payload.length * 3) / 4)
    if (bytes > MAILBOX_MAX_PAYLOAD_BYTES) return { ok: false, reason: 'payload_too_large' }
    normalized.push({
      kind: item.kind as MailboxKind,
      tag: item.tag ?? null,
      payload: item.payload
    })
  }
  return { ok: true, items: normalized }
}

// epoch is copied at write so an old-era item cannot be replayed into a new era.
export async function postMailboxItems(
  db: MailboxDb,
  input: {
    conversationId: string
    epoch: number
    items: ReadonlyArray<{ kind: MailboxKind; tag: string | null; payload: string }>
    now?: Date
  }
): Promise<number> {
  const now = input.now ?? new Date()
  const expiresAt = new Date(now.getTime() + MAILBOX_TTL_MS)
  if (input.items.length === 0) return 0

  // One statement per batch (≤32 items) so a failed item cannot leave half a batch.
  const result = await db.groupMailboxItem.createMany({
    data: input.items.map((item) => ({
      conversationId: input.conversationId,
      epoch: input.epoch,
      kind: item.kind,
      tag: item.tag,
      payload: item.payload,
      createdAt: now,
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

// Old-era items never reach a new-era member.
export async function pullMailboxItems(
  db: MailboxDb,
  input: {
    conversationId: string
    epoch: number
    cursor?: MailboxCursor
    limit?: number
    now?: Date
  }
): Promise<MailboxPull> {
  const now = input.now ?? new Date()
  const limit = Math.min(input.limit ?? MAILBOX_MAX_ITEMS_PER_PULL, MAILBOX_MAX_ITEMS_PER_PULL)

  const items = await db.groupMailboxItem.findMany({
    where: {
      conversationId: input.conversationId,
      epoch: input.epoch,
      expiresAt: { gt: now },
      ...(input.cursor
        ? {
            OR: [
              { createdAt: { gt: input.cursor.createdAt } },
              ...(input.cursor.id
                ? [{ createdAt: input.cursor.createdAt, id: { gt: input.cursor.id } }]
                : [])
            ]
          }
        : {})
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: limit + 1
  })
  const hasMore = items.length > limit
  const pageRows = hasMore ? items.slice(0, limit) : items

  let bytes = 0
  const accepted: MailboxRow[] = []
  let truncated = false
  for (const item of pageRows) {
    bytes += item.payload.length
    if (bytes > MAILBOX_MAX_PULL_BYTES) {
      truncated = true
      break
    }
    accepted.push(item)
  }

  const last = accepted[accepted.length - 1]
  return {
    items: accepted,
    nextCursor: last
      ? formatMailboxCursor(last)
      : input.cursor
        ? input.cursor.id
          ? formatMailboxCursor({ id: input.cursor.id, createdAt: input.cursor.createdAt })
          : input.cursor.createdAt.toISOString()
        : null,
    truncated: truncated || hasMore || accepted.length < pageRows.length
  }
}

export async function purgeExpiredMailbox(db: MailboxDb, now: Date = new Date()): Promise<number> {
  const result = await db.groupMailboxItem.deleteMany({ where: { expiresAt: { lte: now } } })
  return result.count
}
