// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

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

export function isOpaqueToken(value: unknown): value is string {
  return typeof value === 'string' && OPAQUE_TOKEN_RE.test(value)
}

export function hashGroupToken(token: string): string {
  return hashCredentialToken(token)
}

export function newOpaqueToken(): string {
  return randomBytes(MEMBER_TOKEN_BYTES).toString('base64url')
}

export function memberTokenExpiry(now: Date = new Date()): Date {
  return new Date(now.getTime() + MEMBER_TOKEN_TTL_MS)
}

export function groupTokenExpiry(now: Date = new Date()): Date {
  return new Date(now.getTime() + GROUP_TOKEN_TTL_MS)
}

export function groupTokenMatches(
  storedHash: string | null | undefined,
  presented: string
): boolean {
  return credentialTokenMatches(storedHash ?? null, presented)
}

export type MemberTokenStatus = 'ok' | 'refresh' | 'stale'

export function evaluateMemberToken(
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
    findUnique(args: {
      where: { id: string }
      select?: Record<string, unknown>
    }): Promise<GroupTokenConversationRow | null>
  }
  groupState: {
    updateMany(args: {
      where: Record<string, unknown>
      data: Record<string, unknown>
    }): Promise<{ count: number }>
  }
  userHiddenConversation: {
    findUnique(args: { where: { tokenHash: string }; select?: Record<string, boolean> }): Promise<{
      id: string
      conversationId: string
      tokenEpoch: number
      expiresAt: Date
    } | null>
    update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<unknown>
    updateMany(args: {
      where: { conversationId: string }
      data: Record<string, unknown>
    }): Promise<{ count: number }>
    delete(args: { where: { id: string } }): Promise<unknown>
  }
}

export async function rotateGroupToken(
  db: GroupTokenDb,
  conversationId: string,
  now: Date = new Date(),
  requestedToken?: string
): Promise<{ token: string; epoch: number; expiresAt: Date }> {
  if (requestedToken !== undefined && !isOpaqueToken(requestedToken)) {
    throw new Error('INVALID_GROUP_TOKEN')
  }
  const token = requestedToken ?? newOpaqueToken()
  const tokenHash = hashGroupToken(token)
  const expiresAt = groupTokenExpiry(now)

  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await db.conversation.findUnique({
      where: { id: conversationId },
      select: {
        id: true,
        groupState: { select: { authSecret: true, groupEpoch: true, groupTokenExpiresAt: true } }
      }
    })
    const state = current?.groupState ?? null
    if (groupTokenMatches(state?.authSecret ?? null, token)) {
      return {
        token,
        epoch: state?.groupEpoch ?? 0,
        expiresAt: state?.groupTokenExpiresAt ?? expiresAt
      }
    }

    const updated = await db.groupState.updateMany({
      where: {
        conversationId,
        ...(state?.authSecret ? { authSecret: state.authSecret } : { authSecret: null })
      },
      data: {
        authSecret: tokenHash,
        groupEpoch: { increment: 1 },
        groupTokenExpiresAt: expiresAt,
        epochRotatedAt: now
      }
    })
    if (updated.count === 0) continue

    const epoch = (state?.groupEpoch ?? 0) + 1
    // A group rotation must also refresh member rows, or every row goes stale.
    await db.userHiddenConversation.updateMany({
      where: { conversationId },
      data: { tokenEpoch: epoch }
    })
    return { token, epoch, expiresAt }
  }
  throw new Error('GROUP_EPOCH_ROTATION_CONFLICT')
}

export async function refreshMemberToken(
  db: GroupTokenDb,
  rowId: string,
  now: Date = new Date()
): Promise<{ expiresAt: Date }> {
  const expiresAt = memberTokenExpiry(now)
  await db.userHiddenConversation.update({ where: { id: rowId }, data: { expiresAt } })
  return { expiresAt }
}
