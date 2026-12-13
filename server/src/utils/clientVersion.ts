// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

export interface ClientVersionPolicy {
  minimumVersion?: string | undefined
  requireMutations?: boolean | undefined
}

export type ClientVersionReason =
  | 'no-minimum'
  | 'no-header'
  | 'ok'
  | 'too-old'
  | 'strict-no-header'

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

export function isMutationMethod(method: string | undefined | null): boolean {
  if (typeof method !== 'string') return false
  return !READ_METHODS.has(method.trim().toUpperCase())
}

export interface ClientVersionDecision {
  ok: boolean;
  reason: ClientVersionReason;
  clientVersion?: string | undefined;
  minimumVersion?: string | undefined;
}

export function parseClientVersion(raw: string | undefined | null): { major: number; minor: number; patch: number; normalized: string } | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > 64) return null

  const token = trimmed.split(/[/\s]+/).filter(Boolean).pop() ?? ''
  const withoutPrefix = token.replace(/^v/i, '')
  const core = (withoutPrefix.split('+')[0] ?? '').split('-')[0] ?? ''
  const match = /^(\d{1,5})(?:\.(\d{1,5}))?(?:\.(\d{1,5}))?$/.exec(core)
  if (!match) return null

  const [, majorRaw, minorRaw, patchRaw] = match
  if (majorRaw === undefined) return null
  const major = Number(majorRaw)
  const minor = Number(minorRaw ?? '0')
  const patch = Number(patchRaw ?? '0')
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null

  return { major, minor, patch, normalized: `${major}.${minor}.${patch}` }
}

export function compareClientVersions(a: string, b: string): number | null {
  const left = parseClientVersion(a)
  const right = parseClientVersion(b)
  if (!left || !right) return null

  const pairs: Array<[number, number]> = [
    [left.major, right.major],
    [left.minor, right.minor],
    [left.patch, right.patch],
  ]
  for (const [lv, rv] of pairs) {
    if (lv !== rv) return lv < rv ? -1 : 1
  }
  return 0
}

export function evaluateClientVersion(
  header: unknown,
  policy: ClientVersionPolicy = {},
  method: string = 'GET'
): ClientVersionDecision {
  const minimum = parseClientVersion(policy.minimumVersion)
  if (!minimum) return { ok: true, reason: 'no-minimum' }

  const client = typeof header === 'string' ? parseClientVersion(header) : null
  if (!client) {
    if (policy.requireMutations === true && isMutationMethod(method)) {
      return { ok: false, reason: 'strict-no-header', minimumVersion: minimum.normalized }
    }
    return { ok: true, reason: 'no-header', minimumVersion: minimum.normalized }
  }

  if (compareClientVersions(client.normalized, minimum.normalized) === -1) {
    return {
      ok: false,
      reason: 'too-old',
      clientVersion: client.normalized,
      minimumVersion: minimum.normalized,
    }
  }
  return { ok: true, reason: 'ok', clientVersion: client.normalized, minimumVersion: minimum.normalized }
}

export function clientVersionRejectionMessage(decision: ClientVersionDecision): string {
  const minimum = decision.minimumVersion ?? 'terbaru'
  if (decision.reason === 'strict-no-header') {
    return `Versi NYX ini tidak bisa diverifikasi — minimal ${minimum}. `
      + 'Muat ulang halaman; bila masih sama, tutup dan buka lagi aplikasi (PWA) atau pasang ulang dari situs NYX.'
  }
  return `Versi NYX ini (${decision.clientVersion ?? 'tidak diketahui'}) tidak lagi didukung — minimal ${minimum}. `
    + 'Muat ulang halaman; bila masih sama, tutup dan buka lagi aplikasi (PWA) atau pasang ulang dari situs NYX.'
}