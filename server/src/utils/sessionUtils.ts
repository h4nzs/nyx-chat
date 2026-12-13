// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
import type { CookieOptions, Response } from 'express'
import { prisma } from '../lib/prisma.js'
import { redisClient } from '../lib/redis.js'
import { env } from '../config.js'

// One source for cookie options; a host-only cookie breaks the socket.io handshake on split origins.
export function authCookieOptions (): CookieOptions {
  const isProd = env.nodeEnv === 'production'
  return {
    path: '/',
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
    ...(env.cookieDomain ? { domain: env.cookieDomain } : {}),
  }
}

export function clearAuthCookies (res: Response): void {
  const options = authCookieOptions()
  res.clearCookie('at', options)
  res.clearCookie('rt', options)
}

// A guest refresh 401 is normal; do not clear the access cookie on that path.
export function isEphemeralGuestSubject (sub: unknown): boolean {
  return typeof sub === 'string' && sub.startsWith('guest_')
}

export async function revokeFamily (familyId: string): Promise<void> {
  await prisma.refreshToken.updateMany({
    where: { familyId, revokedAt: null },
    data: { revokedAt: new Date() }
  })

  const familyTokens = await prisma.refreshToken.findMany({
    where: { familyId },
    select: { jti: true, expiresAt: true }
  })

  const now = Date.now()
  await Promise.all(familyTokens.map(async (ft) => {
    const expiresIn = Math.floor((new Date(ft.expiresAt).getTime() - now) / 1000)
    if (expiresIn > 0) {
      await redisClient.setEx(`revoked_jti:${ft.jti}`, expiresIn, '1').catch(() => {})
    }
  }))
}
