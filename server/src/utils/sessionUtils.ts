// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import type { CookieOptions, Response } from 'express'
import { prisma } from '../lib/prisma.js'
import { redisClient } from '../lib/redis.js'
import { env } from '../config.js'
import { revokeUserTokens, type TokenGateRedis } from './authGate.js'
import { ACCESS_TOKEN_TTL_SECONDS } from './jwt.js'
import { identityKey } from './redisIdentity.js'
import { invalidateActiveDeviceCache } from './redisResilience.js'
import { revokeConversationTokens, type MembershipRevokeDb } from './routingIdentity.js'

// One source for cookie options; a host-only cookie breaks the socket.io handshake on split origins.
export function authCookieOptions(): CookieOptions {
  const isProd = env.nodeEnv === 'production'
  return {
    path: '/',
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
    ...(env.cookieDomain ? { domain: env.cookieDomain } : {})
  }
}

export function clearAuthCookies(res: Response): void {
  const options = authCookieOptions()
  res.clearCookie('at', options)
  res.clearCookie('rt', options)
}

export interface SessionAccessRedis extends Pick<TokenGateRedis, 'setEx'> {
  del(key: string): Promise<unknown>
  publish(channel: string, message: string): Promise<unknown>
}

// One order for every logout, session removal and device revocation path.
export async function revokeSessionAccess(
  deps: { redis: SessionAccessRedis; prisma: MembershipRevokeDb },
  input: { userId: string; accessJti?: string | null; scope: string; nowMs?: number }
): Promise<void> {
  let watermarkError: unknown
  try {
    await revokeUserTokens(deps.redis, input.userId, input.nowMs)
  } catch (error) {
    watermarkError = error
  }
  if (input.accessJti) {
    await deps.redis
      .setEx(`revoked_jti:${input.accessJti}`, ACCESS_TOKEN_TTL_SECONDS, '1')
      .catch((error: unknown) =>
        console.warn(`[${input.scope}] Failed to blacklist logout JTI:`, error)
      )
  }
  try {
    await deps.redis.del(identityKey('active_device', input.userId))
    await invalidateActiveDeviceCache(input.userId, deps.redis)
  } catch (_re) {}
  await revokeConversationTokens(deps.prisma, input.userId).catch((e: unknown) => {
    console.error(`[${input.scope}] failed to bump conversation token epochs:`, e)
    return 0
  })
  if (watermarkError) throw watermarkError
}

// A guest refresh 401 is normal; do not clear the access cookie on that path.
export function isEphemeralGuestSubject(sub: unknown): boolean {
  return typeof sub === 'string' && sub.startsWith('guest_')
}

export async function revokeFamily(familyId: string): Promise<void> {
  await prisma.refreshToken.updateMany({
    where: { familyId, revokedAt: null },
    data: { revokedAt: new Date() }
  })

  const familyTokens = await prisma.refreshToken.findMany({
    where: { familyId },
    select: { jti: true, expiresAt: true }
  })

  const now = Date.now()
  await Promise.all(
    familyTokens.map(async (ft) => {
      const expiresIn = Math.floor((new Date(ft.expiresAt).getTime() - now) / 1000)
      if (expiresIn > 0) {
        await redisClient.setEx(`revoked_jti:${ft.jti}`, expiresIn, '1').catch(() => {})
      }
    })
  )
}
