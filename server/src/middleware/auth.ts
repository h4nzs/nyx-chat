// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { Request, Response, NextFunction } from 'express'
import { AuthPayload } from '../types/auth.js'
import { verifyTypedToken } from '../utils/jwt.js'
import { redisClient } from '../lib/redis.js'
import { prisma } from '../lib/prisma.js'
import { isOhttpScopeRequestAllowed, isOhttpScopedPayload } from '../utils/ohttpToken.js'
import { evaluateTokenGate, type TokenGateDb } from '../utils/authGate.js'

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  // Normal session: the HttpOnly cookie. Bearer is the fallback for non-browser clients.
  const token =
    req.cookies?.at ||
    (req.headers.authorization?.startsWith('Bearer ')
      ? req.headers.authorization.split(' ')[1]
      : null)

  if (!token) {
    return res.status(401).json({ error: 'Unauthorized' })
  }

  try {
    const payload = verifyTypedToken(token, ['access', 'ohttp']) as AuthPayload | null
    if (!payload) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    if (
      isOhttpScopedPayload(payload as unknown as { scope?: unknown }) &&
      !isOhttpScopeRequestAllowed(req.method, req.originalUrl)
    ) {
      return res.status(403).json({ error: 'OHTTP_SCOPE_DENIED' })
    }

    const gate = await evaluateTokenGate(payload, {
      redis: redisClient,
      db: prisma as unknown as TokenGateDb
    })
    if (!gate.ok) {
      return res
        .status(gate.status)
        .json(gate.reason ? { error: gate.error, reason: gate.reason } : { error: gate.error })
    }

    if (payload.deviceId && !isOhttpScopedPayload(payload as unknown as { scope?: unknown })) {
      const { isActiveDeviceAllowed } = await import('../network/redisBridge.js')
      if (!(await isActiveDeviceAllowed(payload.id, payload.deviceId))) {
        return res.status(401).json({ error: 'This device session is no longer active.' })
      }
    }

    req.user = payload
    if (payload.deviceId) {
      req.deviceId = payload.deviceId
    }
    next()
  } catch (err) {
    console.error('Authentication error:', err)
    return res.status(401).json({ error: 'Unauthorized' })
  }
}

export const requireAdmin = async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!req.user || req.user.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Access Denied: Admins Only' })
    }
    next()
  } catch (_error) {
    res.status(403).json({ error: 'Forbidden' })
  }
}

export function verifyAuth(token?: string): AuthPayload | null {
  if (!token) return null
  return verifyTypedToken(token, ['access']) as AuthPayload | null
}
