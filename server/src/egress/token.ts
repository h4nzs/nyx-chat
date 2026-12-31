// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'

// Carries no user, device or account claim: the egress process cannot link a
// preview to an account even when it holds the token secret.
export const PREVIEW_TOKEN_SCOPE = 'nyx-preview-egress-v1'
export const PREVIEW_TOKEN_TTL_SEC = 120

export interface PreviewTokenClaims {
  jti: string
  iat: number
  exp: number
}

function mac(secret: string, body: string): string {
  return createHmac('sha256', secret).update(`${PREVIEW_TOKEN_SCOPE}.${body}`).digest('base64url')
}

function invalidSecret(secret: string): void {
  if (secret.length < 32) {
    throw new Error('PREVIEW_TOKEN_SECRET must be at least 32 characters')
  }
}

export function signPreviewToken(
  secret: string,
  nowMs: number = Date.now(),
  jti: string = randomUUID()
): string {
  invalidSecret(secret)
  const iat = Math.floor(nowMs / 1000)
  const payload: PreviewTokenClaims = {
    jti,
    iat,
    exp: iat + PREVIEW_TOKEN_TTL_SEC
  }
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${body}.${mac(secret, body)}`
}

export function verifyPreviewToken(
  token: string,
  secret: string,
  nowMs: number = Date.now()
): PreviewTokenClaims | null {
  if (secret.length < 32) return null
  const parts = token.split('.')
  if (parts.length !== 2) return null
  const [body, signature] = parts
  if (!body || !signature) return null
  const expected = mac(secret, body)
  const presented = Buffer.from(signature, 'utf8')
  const wanted = Buffer.from(expected, 'utf8')
  if (presented.length !== wanted.length || !timingSafeEqual(presented, wanted)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const claims = parsed as Record<string, unknown>
  if (typeof claims.jti !== 'string' || claims.jti.length < 8 || claims.jti.length > 128)
    return null
  if (typeof claims.iat !== 'number' || typeof claims.exp !== 'number') return null
  const now = Math.floor(nowMs / 1000)
  if (claims.exp <= now || claims.iat > now + 30) return null
  if (claims.exp - claims.iat > PREVIEW_TOKEN_TTL_SEC + 5) return null
  return { jti: claims.jti, iat: claims.iat, exp: claims.exp }
}
