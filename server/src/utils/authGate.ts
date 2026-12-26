// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { identityKey } from './redisIdentity.js'

export interface TokenGatePayload {
  id: string
  jti?: string
  iatMs?: number
}

export interface TokenGateRedis {
  get(key: string): Promise<string | null>
  setEx(key: string, seconds: number, value: string): Promise<unknown>
}

export interface TokenGateDb {
  user: {
    findUnique(args: unknown): Promise<{ bannedAt: Date | null; banReason: string | null } | null>
  }
}

export type TokenGateResult =
  | { ok: true }
  | { ok: false; status: 401 | 403; error: string; reason?: string }

export type BanVerdict = { banned: false } | { banned: true; reason?: string }

export const SUSPENDED_ERROR = 'ACCESS DENIED: Your account has been suspended.'

const BAN_CACHE_TTL_SECONDS = 900

// 15-minute access token plus one minute clock allowance.
export const TOKEN_REVOCATION_TTL_SECONDS = 16 * 60

// Milliseconds, not seconds: a logout in the same second must still reject the earlier token.
export async function revokeUserTokens(
  redis: Pick<TokenGateRedis, 'setEx'>,
  userId: string,
  nowMs: number = Date.now()
): Promise<void> {
  await redis.setEx(
    identityKey('tokens_revoked_after', userId),
    TOKEN_REVOCATION_TTL_SECONDS,
    String(nowMs)
  )
}

export async function isUserBanned(
  deps: { redis: TokenGateRedis; db: TokenGateDb },
  userId: string
): Promise<BanVerdict> {
  const { redis, db } = deps
  const banCacheKey = `ban_status:${userId}`

  try {
    const cachedStatus = await redis.get(banCacheKey)
    if (cachedStatus === 'BANNED') return { banned: true }
    if (cachedStatus) return { banned: false }

    const user = await db.user.findUnique({
      where: { id: userId },
      select: { bannedAt: true, banReason: true }
    })
    if (user?.bannedAt) {
      await redis.setEx(banCacheKey, BAN_CACHE_TTL_SECONDS, 'BANNED').catch(() => {})
      return { banned: true, reason: user.banReason ?? undefined }
    }
    await redis.setEx(banCacheKey, BAN_CACHE_TTL_SECONDS, 'OK').catch(() => {})
    return { banned: false }
  } catch {
    console.warn('[Auth] Ban cache unavailable — falling back to direct DB query')
    try {
      const user = await db.user.findUnique({
        where: { id: userId },
        select: { bannedAt: true, banReason: true }
      })
      if (user?.bannedAt) return { banned: true, reason: user.banReason ?? undefined }
      return { banned: false }
    } catch {
      // Deliberate: Redis and DB both down means no verdict at all, and refusing
      // every session during an outage is worse than letting a ban lapse.
      console.error('[Auth] Redis AND DB unavailable — skipping ban check entirely')
      return { banned: false }
    }
  }
}

export async function evaluateTokenGate(
  payload: TokenGatePayload,
  deps: { redis: TokenGateRedis; db: TokenGateDb }
): Promise<TokenGateResult> {
  if (payload.jti) {
    try {
      if (await deps.redis.get(`revoked_jti:${payload.jti}`)) {
        return { ok: false, status: 401, error: 'Token revoked. Please login again.' }
      }
    } catch {
      console.warn('[Auth] Redis unavailable — skipping token blacklist check')
    }
  }

  if (typeof payload.iatMs === 'number') {
    try {
      const revokedAfter = await deps.redis.get(identityKey('tokens_revoked_after', payload.id))
      const revokedAt = revokedAfter ? Number(revokedAfter) : Number.NaN
      if (Number.isFinite(revokedAt) && payload.iatMs < revokedAt) {
        return { ok: false, status: 401, error: 'Token revoked. Please login again.' }
      }
    } catch {
      console.warn('[Auth] Redis unavailable — skipping session revocation watermark')
    }
  }

  const ban = await isUserBanned(deps, payload.id)
  if (ban.banned) {
    return { ok: false, status: 403, error: SUSPENDED_ERROR, reason: ban.reason }
  }

  return { ok: true }
}
