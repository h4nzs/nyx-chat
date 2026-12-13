// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { randomBytes } from 'node:crypto'
import { credentialTokenMatches, hashCredentialToken } from './atRestSecrets.js'

export const MEMBER_TOKEN_BYTES = 32
export const OPAQUE_TOKEN_LENGTH = 43
export const OPAQUE_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/

export const MEMBER_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const GROUP_TOKEN_TTL_MS = 24 * 60 * 60 * 1000
// An expired token may pull and refresh, never post.
export const TOKEN_REFRESH_GRACE_MS = 24 * 60 * 60 * 1000

export const MEMBERSHIP_ROW_GRACE_MS = 30 * 24 * 60 * 60 * 1000

export function isOpaqueToken (value: unknown): value is string {
  return typeof value === 'string' && OPAQUE_TOKEN_RE.test(value)
}

export function hashGroupToken (token: string): string {
  return hashCredentialToken(token)
}

export function newOpaqueToken (): string {
  return randomBytes(MEMBER_TOKEN_BYTES).toString('base64url')
}

export function memberTokenExpiry (now: Date = new Date()): Date {
  return new Date(now.getTime() + MEMBER_TOKEN_TTL_MS)
}

export function groupTokenExpiry (now: Date = new Date()): Date {
  return new Date(now.getTime() + GROUP_TOKEN_TTL_MS)
}

export function groupTokenMatches (storedHash: string | null | undefined, presented: string): boolean {
  return credentialTokenMatches(storedHash ?? null, presented)
}

export type MemberTokenStatus = 'ok' | 'refresh' | 'stale'

export function evaluateMemberToken (
  row: { tokenEpoch: number; expiresAt: Date | string },
  groupEpoch: number,
  now: Date = new Date()
): MemberTokenStatus {
  if (row.tokenEpoch !== groupEpoch) return 'stale'
  const expiresAt = new Date(row.expiresAt).getTime()
  if (expiresAt <= now.getTime() - TOKEN_REFRESH_GRACE_MS) return 'stale'
  const remaining = expiresAt - now.getTime()
  if (remaining <= MEMBER_TOKEN_TTL_MS / 4) return 'refresh'
  return 'ok'
}

export interface GroupTokenConversationRow {
  id: string
  groupState?: {
    authSecret?: string | null
    groupEpoch?: number | null
    groupTokenExpiresAt?: Date | null
    epochRotatedAt?: Date | null
  } | null
  createdAt?: Date | null
  messageSeq?: number | null
}

export interface GroupTokenDb {
  conversation: {
    findUnique (args: {
      where: { id: string }
      select?: Record<string, unknown>
    }): Promise<GroupTokenConversationRow | null>
  }
  groupState: {
    update (args: {
      where: { conversationId: string }
      data: Record<string, unknown>
      select?: Record<string, boolean>
    }): Promise<{ groupEpoch?: number | null }>
  }
  userHiddenConversation: {
    findUnique (args: {
      where: { tokenHash: string }
      select?: Record<string, boolean>
    }): Promise<{
      id: string
      conversationId: string
      tokenEpoch: number
      expiresAt: Date
    } | null>
    update (args: {
      where: { id: string }
      data: Record<string, unknown>
    }): Promise<unknown>
    updateMany (args: {
      where: { conversationId: string }
      data: Record<string, unknown>
    }): Promise<{ count: number }>
    delete (args: { where: { id: string } }): Promise<unknown>
  }
}

export async function rotateGroupToken (
  db: GroupTokenDb,
  conversationId: string,
  now: Date = new Date()
): Promise<{ token: string; epoch: number; expiresAt: Date }> {
  const token = newOpaqueToken()
  const expiresAt = groupTokenExpiry(now)
  const updated = await db.groupState.update({
    where: { conversationId },
    data: {
      authSecret: hashGroupToken(token),
      groupEpoch: { increment: 1 },
      groupTokenExpiresAt: expiresAt,
      epochRotatedAt: now,
    },
    select: { groupEpoch: true },
  })
  const epoch = updated.groupEpoch ?? 0
  // A group rotation must also refresh member rows, or every row goes stale.
  await db.userHiddenConversation.updateMany({
    where: { conversationId },
    data: { tokenEpoch: epoch },
  })
  return { token, epoch, expiresAt }
}

export async function refreshMemberToken (
  db: GroupTokenDb,
  rowId: string,
  now: Date = new Date()
): Promise<{ expiresAt: Date }> {
  const expiresAt = memberTokenExpiry(now)
  await db.userHiddenConversation.update({ where: { id: rowId }, data: { expiresAt } })
  return { expiresAt }
}
