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

export type TokenGateResult = { ok: true } | { ok: false; status: 401 | 403; error: string }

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

export async function evaluateTokenGate(
  payload: TokenGatePayload,
  deps: { redis: TokenGateRedis }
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

  return { ok: true }
}
