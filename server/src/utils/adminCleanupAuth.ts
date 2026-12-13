// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { safeEqualStrings } from './validate.js'

export type AdminCleanupReason =
  | 'ok'
  | 'ip-not-allowed'
  | 'secret-not-configured'
  | 'bad-key'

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

export function resolveAdminCleanupSecret(env: AdminCleanupAuthEnv): { secret: string | null; dedicated: boolean } {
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

export function adminCleanupConfigWarnings(env: AdminCleanupAuthEnv & { nodeEnv?: string }): string[] {
  const warnings: string[] = []
  const { secret, dedicated } = resolveAdminCleanupSecret(env)
  const isProd = env.nodeEnv === 'production'

  if (secret === null) {
    warnings.push('ADMIN_CLEANUP_SECRET/CHAT_SECRET kosong — POST /api/admin/cleanup akan SELALU menolak (fail-closed).')
    return warnings
  }
  if (!dedicated && isProd) {
    warnings.push('ADMIN_CLEANUP_SECRET tidak diset — /api/admin/cleanup memakai CHAT_SECRET. Sebaiknya pakai rahasia terpisah: CHAT_SECRET juga dipakai fitur lain, jadi membocorkannya berarti bisa menghancurkan akun dorman.')
  }
  if (isProd && parseAdminCleanupAllowlist(env.ipAllowlist).length === 0) {
    warnings.push('ADMIN_CLEANUP_IP_ALLOWLIST kosong — /api/admin/cleanup bisa dipanggil dari IP mana pun yang punya kunci (docs/10 §10.13).')
  }
  return warnings
}
