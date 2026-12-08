import jwt, { JwtPayload, SignOptions } from 'jsonwebtoken'
import crypto from 'node:crypto'
import { env } from '../config.js'

/** Access-token lifetime in seconds. Also the blacklist TTL for a revoked JTI. */
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60
const ACCESS_TTL = `${ACCESS_TOKEN_TTL_SECONDS}s`
const REFRESH_TTL_SEC = 60 * 60 * 24 * 30 // 30d

export function signTransportTicket (payload: object) {
  return jwt.sign(payload, env.jwtSecret, { expiresIn: '15s' })
}

export function signAccessToken (payload: string | Buffer | object, opts: SignOptions = {}) {
  if (env.nodeEnv === 'production' && env.jwtSecret === 'dev-secret') {
    throw new Error('JWT_SECRET must be set in production environment')
  }
  return jwt.sign(payload, env.jwtSecret, { expiresIn: ACCESS_TTL, ...opts })
}

export function verifyJwt (token: string): JwtPayload | string | null {
  try {
    return jwt.verify(token, env.jwtSecret)
  } catch {
    return null
  }
}

export function newJti (): string {
  return crypto.randomUUID()
}

export function refreshExpiryDate (): Date {
  return new Date(Date.now() + REFRESH_TTL_SEC * 1000)
}
