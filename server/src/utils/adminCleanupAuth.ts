// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { safeEqualStrings } from './validate.js'

export type AdminCleanupReason = 'ok' | 'ip-not-allowed' | 'secret-not-configured' | 'bad-key'

export interface AdminCleanupDecision {
  ok: boolean
  reason: AdminCleanupReason
  dedicatedSecret: boolean
}

export interface AdminCleanupAuthInput {
  providedKey: unknown
  clientIp?: string | undefined
}

export interface AdminCleanupAuthEnv {
  cleanupSecret?: string | undefined
  chatSecret?: string | undefined
  ipAllowlist?: string | undefined
}

export function parseAdminCleanupAllowlist(raw: string | undefined | null): string[] {
  if (typeof raw !== 'string' || raw.trim() === '') return []
  const seen = new Set<string>()
  for (const entry of raw.split(',')) {
    const value = entry.trim().toLowerCase()
    if (value !== '') seen.add(value)
  }
  return [...seen]
}

export function resolveAdminCleanupSecret(env: AdminCleanupAuthEnv): {
  secret: string | null
  dedicated: boolean
} {
  const dedicated = typeof env.cleanupSecret === 'string' ? env.cleanupSecret.trim() : ''
  if (dedicated !== '') return { secret: dedicated, dedicated: true }
  const fallback = typeof env.chatSecret === 'string' ? env.chatSecret.trim() : ''
  return { secret: fallback !== '' ? fallback : null, dedicated: false }
}

export function authorizeAdminCleanup(
  input: AdminCleanupAuthInput,
  env: AdminCleanupAuthEnv
): AdminCleanupDecision {
  const { secret, dedicated } = resolveAdminCleanupSecret(env)

  const allowlist = parseAdminCleanupAllowlist(env.ipAllowlist)
  if (allowlist.length > 0) {
    const ip = (input.clientIp ?? '').trim().toLowerCase()
    if (ip === '' || !allowlist.includes(ip)) {
      return { ok: false, reason: 'ip-not-allowed', dedicatedSecret: dedicated }
    }
  }

  if (secret === null) {
    return { ok: false, reason: 'secret-not-configured', dedicatedSecret: false }
  }

  if (typeof input.providedKey !== 'string' || !safeEqualStrings(input.providedKey, secret)) {
    return { ok: false, reason: 'bad-key', dedicatedSecret: dedicated }
  }

  return { ok: true, reason: 'ok', dedicatedSecret: dedicated }
}

export function adminCleanupConfigWarnings(
  env: AdminCleanupAuthEnv & { nodeEnv?: string }
): string[] {
  const warnings: string[] = []
  const { secret, dedicated } = resolveAdminCleanupSecret(env)
  const isProd = env.nodeEnv === 'production'

  if (secret === null) {
    warnings.push(
      'ADMIN_CLEANUP_SECRET/CHAT_SECRET is empty — POST /api/admin/cleanup will ALWAYS reject (fail-closed).'
    )
    return warnings
  }
  if (!dedicated && isProd) {
    warnings.push(
      'ADMIN_CLEANUP_SECRET is not set — /api/admin/cleanup uses CHAT_SECRET. Prefer a separate secret: CHAT_SECRET is also used by other features, so leaking it means dormant accounts can be destroyed.'
    )
  }
  if (isProd && parseAdminCleanupAllowlist(env.ipAllowlist).length === 0) {
    warnings.push(
      'ADMIN_CLEANUP_IP_ALLOWLIST is empty — /api/admin/cleanup can be called from any IP that has the key (docs/10 §10.13).'
    )
  }
  return warnings
}
