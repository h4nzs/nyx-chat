import { Request, Response, NextFunction } from 'express'
import { AuthPayload } from '../types/auth.js'
import { verifyTypedToken } from '../utils/jwt.js'
import { redisClient } from '../lib/redis.js'
import { prisma } from '../lib/prisma.js'
import { isOhttpScopeRequestAllowed, isOhttpScopedPayload } from '../utils/ohttpToken.js'
import { evaluateTokenGate, type TokenGateDb } from '../utils/authGate.js'

// === REST API middleware ===
export async function requireAuth (req: Request, res: Response, next: NextFunction) {
  // Read the token from the cookie first
  const token = req.cookies?.at || // access token from the HttpOnly cookie (normal session)
    (req.headers.authorization?.startsWith('Bearer ')
      ? req.headers.authorization.split(' ')[1]
      : null)

  if (!token) {
    return res.status(401).json({ error: 'Unauthorized' })
  }

  try {
    // A refresh token is signed with the same secret but must never act as a
    // session; only access tokens and OHTTP-scoped tokens pass this check.
    const payload = verifyTypedToken(token, ['access', 'ohttp']) as AuthPayload | null
    if (!payload) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    // [docs/35 Phase 3] OHTTP carriage token: 120-second life and ONLY for the
    // allowlisted targets (GET search/prekey). Without this check a token leaked
    // from an envelope has the same power as a full session.
    if (isOhttpScopedPayload(payload as unknown as { scope?: unknown }) &&
        !isOhttpScopeRequestAllowed(req.method, req.originalUrl)) {
      return res.status(403).json({ error: 'OHTTP_SCOPE_DENIED' })
    }

    // ========== BLACKLIST + BAN: one rule for REST and realtime ==========
    // This block used to live only here, so the socket door accepted revoked
    // tokens and banned accounts. The logic now lives in `utils/authGate.ts`
    // and `realtime/gateway.ts` uses it too.
    const gate = await evaluateTokenGate(payload, {
      redis: redisClient,
      db: prisma as unknown as TokenGateDb,
    })
    if (!gate.ok) {
      return res.status(gate.status).json(
        gate.reason ? { error: gate.error, reason: gate.reason } : { error: gate.error }
      )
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

// === Token verification helper ===
export function verifyAuth (token?: string): AuthPayload | null {
  if (!token) return null
  return verifyTypedToken(token, ['access']) as AuthPayload | null
}
