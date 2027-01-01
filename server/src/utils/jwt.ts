// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import jwt, { JwtPayload, SignOptions } from 'jsonwebtoken'
import crypto from 'node:crypto'
import { env } from '../config.js'

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60
const ACCESS_TTL = `${ACCESS_TOKEN_TTL_SECONDS}s`
const REFRESH_TTL_SEC = 60 * 60 * 24 * 30

// The typ claim is checked: a refresh token must never open a socket or the data plane.
export type TokenType = 'access' | 'refresh' | 'transport' | 'ohttp'

export function signTransportTicket(payload: object) {
  return jwt.sign({ ...payload, iatMs: Date.now(), typ: 'transport' }, env.jwtSecret, {
    expiresIn: '15s'
  })
}

export function signAccessToken(payload: string | Buffer | object, opts: SignOptions = {}) {
  if (env.nodeEnv === 'production' && env.jwtSecret === 'dev-secret') {
    throw new Error('JWT_SECRET must be set in production environment')
  }
  const claims =
    typeof payload === 'object' && !Buffer.isBuffer(payload)
      ? { iatMs: Date.now(), ...payload, typ: 'access' }
      : payload
  return jwt.sign(claims, env.jwtSecret, { expiresIn: ACCESS_TTL, ...opts })
}

export function signRefreshToken(payload: object) {
  return jwt.sign({ ...payload, typ: 'refresh' }, env.jwtSecret, { expiresIn: REFRESH_TTL_SEC })
}

export function verifyJwt(token: string): JwtPayload | string | null {
  try {
    return jwt.verify(token, env.jwtSecret)
  } catch {
    return null
  }
}

// A token without typ is rejected; accepting it would restore type confusion.
export function verifyTypedToken(
  token: string,
  allowedTypes: readonly TokenType[]
): JwtPayload | null {
  const payload = verifyJwt(token)
  if (!payload || typeof payload === 'string') return null
  const typ = payload.typ
  if (typeof typ !== 'string' || !allowedTypes.includes(typ as TokenType)) return null
  return payload
}

export function newJti(): string {
  return crypto.randomUUID()
}

export function refreshExpiryDate(): Date {
  return new Date(Date.now() + REFRESH_TTL_SEC * 1000)
}
