// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Opaque mailbox delivery capabilities (docs/45 8D/8E). Rows store only token
// hashes, tags, epochs and expiry: no userId, no FK and no join path to an
// account; grants carry no tag and renew through the anonymous grant route.

import { createHash, createHmac, randomBytes } from 'node:crypto'

export const MAILBOX_CREDENTIAL_TTL_MS = 24 * 60 * 60 * 1000
export const MAILBOX_GRANT_TTL_MS = 24 * 60 * 60 * 1000
export const MAILBOX_HANDLE_EPOCH_MS = 24 * 60 * 60 * 1000
// Current handle plus two previous handles stay valid for pulls during rotation.
export const MAILBOX_HANDLE_RETENTION = 3
const MAILBOX_GRANT_DOMAIN = 'nyx-mailbox-grant-v1'
const MAILBOX_TAG_DOMAIN = 'nyx-mailbox-v2'
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/

export interface MailboxCredentialRow {
  id: string
  tokenHash: string
  tag: string
  epoch: number
  expiresAt: Date
}

export interface MailboxCredentialDb {
  mailboxCredential: {
    findMany(args: {
      where: Record<string, unknown>
      select?: Record<string, boolean>
    }): Promise<Array<{ tag?: string; tokenHash?: string; epoch?: number }>>
    deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>
    upsert(args: {
      where: { tag: string }
      create: Record<string, unknown>
      update: Record<string, unknown>
    }): Promise<unknown>
  }
}

export interface MailboxGrantDb {
  mailboxGrant: {
    findUnique(args: {
      where: { tokenHash: string }
    }): Promise<{ expiresAt: Date; tagSeed?: string | null } | null>
    findMany(args: {
      where: Record<string, unknown>
      select?: Record<string, boolean>
    }): Promise<Array<{ tokenHash?: string; expiresAt?: Date; tagSeed?: string | null }>>
    upsert(args: {
      where: { tokenHash: string }
      create: Record<string, unknown>
      update: Record<string, unknown>
    }): Promise<unknown>
    deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>
  }
}

export type MailboxValidationDb = MailboxCredentialDb & MailboxGrantDb

export function isMailboxCredentialToken(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_RE.test(value)
}

export function mailboxHandleEpoch(nowMs: number = Date.now()): number {
  return Math.floor(nowMs / MAILBOX_HANDLE_EPOCH_MS)
}

export function retainedHandleEpochs(nowMs: number = Date.now()): number[] {
  const current = mailboxHandleEpoch(nowMs)
  return Array.from({ length: MAILBOX_HANDLE_RETENTION }, (_, i) => current - i)
}

// Tags derive from the shared tag seed; pull credentials derive from the private grant token.
export function deriveExpectedMailboxTag(input: { tagSeed: string; epoch: number }): string {
  return createHmac('sha256', input.tagSeed)
    .update(`${MAILBOX_TAG_DOMAIN}:${input.epoch}`)
    .digest('base64url')
}

export function deriveMailboxTagSeed(memberToken: string): string {
  return createHmac('sha256', memberToken).update(MAILBOX_GRANT_DOMAIN).digest('base64url')
}

export function hashMailboxGrantForGrantToken(grantToken: string): string {
  return hashMailboxCredentialToken(grantToken)
}

export async function issueMailboxGrantByHash(
  db: MailboxGrantDb,
  input: { tokenHash: string; tagSeed: string; now?: Date; expiresAt?: Date }
): Promise<{ expiresAt: Date }> {
  if (!isMailboxCredentialToken(input.tagSeed)) throw new Error('MAILBOX_TAG_SEED_INVALID')
  const now = input.now ?? new Date()
  const expiresAt = input.expiresAt ?? new Date(now.getTime() + MAILBOX_GRANT_TTL_MS)
  await db.mailboxGrant.upsert({
    where: { tokenHash: input.tokenHash },
    create: { tokenHash: input.tokenHash, tagSeed: input.tagSeed, expiresAt },
    update: { tagSeed: input.tagSeed, expiresAt }
  })
  return { expiresAt }
}

export async function issueMailboxGrant(
  db: MailboxGrantDb,
  input: { grantToken: string; tagSeed: string; now?: Date; expiresAt?: Date }
): Promise<{ expiresAt: Date }> {
  if (!isMailboxCredentialToken(input.grantToken) || !isMailboxCredentialToken(input.tagSeed)) {
    throw new Error('MAILBOX_GRANT_TOKEN_INVALID')
  }
  return issueMailboxGrantByHash(db, {
    tokenHash: hashMailboxGrantForGrantToken(input.grantToken),
    tagSeed: input.tagSeed,
    now: input.now,
    expiresAt: input.expiresAt
  })
}

export async function resolveMailboxGrant(
  db: MailboxGrantDb,
  input: { grantToken: string; tag?: string; now?: Date }
): Promise<
  { ok: true; epoch: number; expiresAt: Date } | { ok: false; reason: 'unknown' | 'tag_mismatch' }
> {
  if (!isMailboxCredentialToken(input.grantToken)) return { ok: false, reason: 'unknown' }
  const now = input.now ?? new Date()
  const row = await db.mailboxGrant.findUnique({
    where: { tokenHash: hashMailboxGrantForGrantToken(input.grantToken) }
  })
  if (!row || row.expiresAt.getTime() <= now.getTime() || !row.tagSeed) {
    return { ok: false, reason: 'unknown' }
  }
  const epochs = retainedHandleEpochs(now.getTime())
  if (input.tag !== undefined) {
    const matched = epochs.find(
      (epoch) => deriveExpectedMailboxTag({ tagSeed: row.tagSeed!, epoch }) === input.tag
    )
    if (matched === undefined) return { ok: false, reason: 'tag_mismatch' }
    return { ok: true, epoch: matched, expiresAt: row.expiresAt }
  }
  return { ok: true, epoch: epochs[0]!, expiresAt: row.expiresAt }
}

export function generateMailboxCredentialToken(): string {
  return randomBytes(32).toString('base64url')
}

export function hashMailboxCredentialToken(token: string): string {
  return createHash('sha256').update(token).digest('base64url')
}

export async function issueMailboxCredential(
  db: MailboxCredentialDb,
  input: {
    tag: string
    epoch: number
    pushSubscriptionSealed?: string | null
    now?: Date
    expiresAt?: Date
  }
): Promise<{ token: string; expiresAt: Date }> {
  const now = input.now ?? new Date()
  const token = generateMailboxCredentialToken()
  const expiresAt = new Date(now.getTime() + MAILBOX_CREDENTIAL_TTL_MS)
  if (input.expiresAt && input.expiresAt.getTime() < expiresAt.getTime()) {
    expiresAt.setTime(input.expiresAt.getTime())
  }
  // One active capability per tag (unique tag): upsert rotates it atomically.
  const credentialData = {
    tokenHash: hashMailboxCredentialToken(token),
    epoch: input.epoch,
    expiresAt,
    ...(input.pushSubscriptionSealed ? { pushSubscription: input.pushSubscriptionSealed } : {})
  }
  await db.mailboxCredential.upsert({
    where: { tag: input.tag },
    create: { tag: input.tag, ...credentialData },
    update: credentialData
  })
  return { token, expiresAt }
}

export async function validateMailboxCredentials(
  db: MailboxValidationDb,
  input: {
    tags: readonly string[]
    credentials: ReadonlyArray<{ tag: string; credential: string; grantToken?: string }>
    now?: Date
    requireGrant?: boolean
  }
): Promise<{ ok: true } | { ok: false; reason: 'missing_credentials' | 'bad_credentials' }> {
  const now = input.now ?? new Date()
  const tags = [...new Set(input.tags)]
  if (tags.length === 0) return { ok: false, reason: 'missing_credentials' }
  const requireGrant = input.requireGrant !== false

  const epochs = retainedHandleEpochs(now.getTime())
  const presentedCredentials: Array<{
    tag: string
    credential: string
    grantToken?: string
    grantHash?: string
  }> = []
  for (const entry of input.credentials) {
    if (!isMailboxCredentialToken(entry.credential) || !tags.includes(entry.tag)) {
      return { ok: false, reason: 'bad_credentials' }
    }
    if (requireGrant && !isMailboxCredentialToken(entry.grantToken)) {
      return { ok: false, reason: 'bad_credentials' }
    }
    presentedCredentials.push({
      tag: entry.tag,
      credential: entry.credential,
      ...(entry.grantToken ? { grantToken: entry.grantToken } : {}),
      ...(entry.grantToken ? { grantHash: hashMailboxGrantForGrantToken(entry.grantToken) } : {})
    })
  }

  const grantTagSeeds = new Map<string, string>()
  if (requireGrant) {
    const grantHashes = new Set(
      presentedCredentials
        .map((entry) => entry.grantHash)
        .filter((hash): hash is string => typeof hash === 'string')
    )
    const grants = await db.mailboxGrant.findMany({
      where: { tokenHash: { in: [...grantHashes] }, expiresAt: { gt: now } },
      select: { tokenHash: true, tagSeed: true }
    })
    for (const grant of grants) {
      if (typeof grant.tokenHash === 'string' && typeof grant.tagSeed === 'string') {
        grantTagSeeds.set(grant.tokenHash, grant.tagSeed)
      }
    }
    if (grantTagSeeds.size !== grantHashes.size) return { ok: false, reason: 'bad_credentials' }
  }

  const byTag = new Map<string, { credential: string; grantToken?: string; epoch: number }>()
  for (const entry of presentedCredentials) {
    let matchedEpoch: number | undefined
    if (entry.grantHash) {
      const tagSeed = grantTagSeeds.get(entry.grantHash)
      if (!tagSeed) return { ok: false, reason: 'bad_credentials' }
      matchedEpoch = epochs.find(
        (epoch) => deriveExpectedMailboxTag({ tagSeed, epoch }) === entry.tag
      )
      if (matchedEpoch === undefined) return { ok: false, reason: 'bad_credentials' }
    }
    const existing = byTag.get(entry.tag)
    if (existing) {
      if (
        existing.credential !== entry.credential ||
        existing.grantToken !== entry.grantToken ||
        existing.epoch !== (matchedEpoch ?? 0)
      ) {
        return { ok: false, reason: 'bad_credentials' }
      }
      continue
    }
    byTag.set(entry.tag, {
      credential: entry.credential,
      grantToken: entry.grantToken,
      epoch: matchedEpoch ?? 0
    })
  }
  if (tags.some((tag) => !byTag.has(tag))) return { ok: false, reason: 'missing_credentials' }

  const rows = await db.mailboxCredential.findMany({
    where: { tag: { in: tags }, expiresAt: { gt: now } },
    select: { tag: true, tokenHash: true, epoch: true }
  })
  const byRow = new Map<string, { tokenHash: string; epoch?: number }>()
  for (const row of rows) {
    if (typeof row.tag === 'string' && typeof row.tokenHash === 'string') {
      byRow.set(row.tag, { tokenHash: row.tokenHash, epoch: row.epoch })
    }
  }
  for (const tag of tags) {
    const presented = byTag.get(tag)!
    const row = byRow.get(tag)
    if (!row || row.tokenHash !== hashMailboxCredentialToken(presented.credential)) {
      return { ok: false, reason: 'bad_credentials' }
    }
    if (presented.grantToken && row.epoch !== presented.epoch) {
      return { ok: false, reason: 'bad_credentials' }
    }
  }

  return { ok: true }
}

export async function revokeMailboxCredentialByToken(
  db: MailboxCredentialDb,
  token: string
): Promise<boolean> {
  if (!isMailboxCredentialToken(token)) return false
  const result = await db.mailboxCredential.deleteMany({
    where: { tokenHash: hashMailboxCredentialToken(token) }
  })
  return result.count > 0
}
