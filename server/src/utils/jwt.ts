import jwt, { JwtPayload, SignOptions } from 'jsonwebtoken'
import crypto from 'node:crypto'
import { env } from '../config.js'

/** Access-token lifetime in seconds. Also the blacklist TTL for a revoked JTI. */
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60
const ACCESS_TTL = `${ACCESS_TOKEN_TTL_SECONDS}s`
const REFRESH_TTL_SEC = 60 * 60 * 24 * 30 // 30d

/**
 * Token kind carried in the `typ` claim.
 *
 * Two credentials signed with the same secret are not interchangeable: a
 * refresh token must never open a socket or the WebTransport data plane, and a
 * transport ticket must never be replayed as an access token. Verification
 * therefore checks the claim instead of trusting "signed with JWT_SECRET".
 */
export type TokenType = 'access' | 'refresh' | 'transport' | 'ohttp'

export function signTransportTicket (payload: object) {
  return jwt.sign({ ...payload, typ: 'transport' }, env.jwtSecret, { expiresIn: '15s' })
}

/** Access token (15 min). Always carries `typ: 'access'`. */
export function signAccessToken (payload: string | Buffer | object, opts: SignOptions = {}) {
  if (env.nodeEnv === 'production' && env.jwtSecret === 'dev-secret') {
    throw new Error('JWT_SECRET must be set in production environment')
  }
  const claims = typeof payload === 'object' && !Buffer.isBuffer(payload)
    ? { ...payload, typ: 'access' }
    : payload
  return jwt.sign(claims, env.jwtSecret, { expiresIn: ACCESS_TTL, ...opts })
}

/** Refresh token (30 days). Always carries `typ: 'refresh'`. */
export function signRefreshToken (payload: object) {
  return jwt.sign({ ...payload, typ: 'refresh' }, env.jwtSecret, { expiresIn: REFRESH_TTL_SEC })
}

export function verifyJwt (token: string): JwtPayload | string | null {
  try {
    return jwt.verify(token, env.jwtSecret)
  } catch {
    return null
  }
}

/**
 * Verify the signature, then require one of `allowedTypes` in the `typ` claim.
 * A token without the claim is rejected: silently accepting it would keep the
 * token-type confusion this check exists to close.
 */
export function verifyTypedToken (
  token: string,
  allowedTypes: readonly TokenType[],
): JwtPayload | null {
  const payload = verifyJwt(token)
  if (!payload || typeof payload === 'string') return null
  const typ = payload.typ
  if (typeof typ !== 'string' || !allowedTypes.includes(typ as TokenType)) return null
  return payload
}

export function newJti (): string {
  return crypto.randomUUID()
}

export function refreshExpiryDate (): Date {
  return new Date(Date.now() + REFRESH_TTL_SEC * 1000)
}
