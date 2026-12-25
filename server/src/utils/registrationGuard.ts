// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// No PII: IP, installation and ASN are HMAC-tagged; raw IPs are never stored.

import { ApiError } from './errors.js'
import { deviceInstallationTag, pepperedIdentifier } from './atRestSecrets.js'
import { asnIndexFromEnv, lookupAsn } from './asnLookup.js'
import { incCounter, REGISTRATION_GUARD_OBSERVED } from './metrics.js'

export const REGISTRATION_BURST_WINDOW_SECONDS = 3600

export const REGISTRATION_SYBIL_WINDOW_SECONDS = 600

export const REGISTRATION_MAX_PER_SOURCE = 20

export const REGISTRATION_MAX_PER_INSTALLATION = 10

export const REGISTRATION_MAX_PER_ASN = 100

export const REGISTRATION_SYBIL_BURST_MAX_PER_ASN = 25

export type RegistrationCounterFn = (key: string, ttlSeconds: number) => Promise<number>

export type RegistrationGuardMode = 'off' | 'shadow' | 'on'

// Empty/undefined is the default-on mode; explicit off/false/0 is the kill switch.
export function parseRegistrationGuardMode(
  value: string | undefined | null
): RegistrationGuardMode {
  const normalized = (value ?? '').trim().toLowerCase()
  if (normalized === '' || normalized === 'on' || normalized === 'true' || normalized === '1') {
    return 'on'
  }
  if (normalized === 'shadow') return 'shadow'
  return 'off'
}

export function isKnownRegistrationGuardModeValue(value: string | undefined | null): boolean {
  const normalized = (value ?? '').trim().toLowerCase()
  return (
    normalized === '' || ['on', 'true', '1', 'shadow', 'off', 'false', '0'].includes(normalized)
  )
}

export interface RegistrationGuardObservation {
  mode: RegistrationGuardMode
  verdict: RegistrationBurstVerdict
  counts: {
    source: number | null
    installation: number | null
    asn: number | null
    asnBurst: number | null
  }
}

const observationReason = (verdict: RegistrationBurstVerdict): string =>
  verdict.reason ?? (verdict.requireAttestation ? 'BURST' : 'none')

export interface RegistrationBurstInput {
  sourceCount: number
  installationCount: number | null
  asnCount?: number | null
  asnBurstCount?: number | null
}

export interface RegistrationBurstVerdict {
  allowed: boolean
  retryAfterSeconds?: number
  reason?: 'SOURCE' | 'INSTALLATION' | 'ASN'
  requireAttestation: boolean
}

const isOver = (count: number | null | undefined, limit: number, inclusive = false): boolean =>
  typeof count === 'number' &&
  Number.isFinite(count) &&
  (inclusive ? count >= limit : count > limit)

export function evaluateRegistrationBurst(input: RegistrationBurstInput): RegistrationBurstVerdict {
  if (isOver(input.sourceCount, REGISTRATION_MAX_PER_SOURCE)) {
    return {
      allowed: false,
      retryAfterSeconds: REGISTRATION_BURST_WINDOW_SECONDS,
      reason: 'SOURCE',
      requireAttestation: false
    }
  }
  if (isOver(input.installationCount, REGISTRATION_MAX_PER_INSTALLATION)) {
    return {
      allowed: false,
      retryAfterSeconds: REGISTRATION_BURST_WINDOW_SECONDS,
      reason: 'INSTALLATION',
      requireAttestation: false
    }
  }
  if (isOver(input.asnCount, REGISTRATION_MAX_PER_ASN, true)) {
    return {
      allowed: false,
      retryAfterSeconds: REGISTRATION_BURST_WINDOW_SECONDS,
      reason: 'ASN',
      requireAttestation: false
    }
  }
  const requireAttestation = isOver(input.asnBurstCount, REGISTRATION_SYBIL_BURST_MAX_PER_ASN, true)
  return { allowed: true, requireAttestation }
}

export const registrationSourceKey = (ip: string): string =>
  `regburst:src:${pepperedIdentifier(`ip:${ip}`)}`

export const registrationInstallationKey = (installationId: string): string =>
  `regburst:inst:${deviceInstallationTag(installationId)}`

export const registrationAsnKey = (asn: string): string =>
  `regburst:asn:${pepperedIdentifier(`asn:${asn}`)}`

export const registrationAsnBurstKey = (asn: string): string =>
  `regburst:asnfast:${pepperedIdentifier(`asn:${asn}`)}`

export const makeRegistrationGuard =
  (incr: RegistrationCounterFn, mode: RegistrationGuardMode | boolean = 'off') =>
  async (opts: {
    ip: string
    installationId?: string
    asn?: string | null
    onObservation?: (observation: RegistrationGuardObservation) => void
  }): Promise<{ requireAttestation: boolean; observation?: RegistrationGuardObservation }> => {
    const effectiveMode: RegistrationGuardMode =
      typeof mode === 'boolean' ? (mode ? 'on' : 'off') : mode
    if (effectiveMode === 'off') return { requireAttestation: false }

    const sourceCount = await incr(
      registrationSourceKey(opts.ip),
      REGISTRATION_BURST_WINDOW_SECONDS
    )
    const installationCount = opts.installationId
      ? await incr(
          registrationInstallationKey(opts.installationId),
          REGISTRATION_BURST_WINDOW_SECONDS
        )
      : null

    let asnCount: number | null = null
    let asnBurstCount: number | null = null
    if (opts.asn) {
      asnCount = await incr(registrationAsnKey(opts.asn), REGISTRATION_BURST_WINDOW_SECONDS)
      asnBurstCount = await incr(
        registrationAsnBurstKey(opts.asn),
        REGISTRATION_SYBIL_WINDOW_SECONDS
      )
    }

    const verdict = evaluateRegistrationBurst({
      sourceCount,
      installationCount,
      asnCount,
      asnBurstCount
    })

    if (effectiveMode === 'shadow') {
      const action = !verdict.allowed
        ? 'would_block'
        : verdict.requireAttestation
          ? 'would_attest'
          : 'allowed'
      incCounter(REGISTRATION_GUARD_OBSERVED, { action, reason: observationReason(verdict) })
      const observation: RegistrationGuardObservation = {
        mode: 'shadow',
        verdict,
        counts: {
          source: sourceCount,
          installation: installationCount,
          asn: asnCount,
          asnBurst: asnBurstCount
        }
      }
      opts.onObservation?.(observation)
      return { requireAttestation: false, observation }
    }

    if (!verdict.allowed) {
      incCounter(REGISTRATION_GUARD_OBSERVED, {
        action: 'blocked',
        reason: observationReason(verdict)
      })
      const scope =
        verdict.reason === 'SOURCE'
          ? 'network'
          : verdict.reason === 'INSTALLATION'
            ? 'device'
            : 'network operator'
      throw new ApiError(
        429,
        `REGISTRATION_BURST_LIMIT: Too many accounts created from this ${scope}. Please try again later.`
      )
    }
    incCounter(REGISTRATION_GUARD_OBSERVED, {
      action: verdict.requireAttestation ? 'require_attestation' : 'allowed',
      reason: observationReason(verdict)
    })
    return { requireAttestation: verdict.requireAttestation }
  }

const REG_BURST_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return current
`

export async function enforceRegistrationBurst(opts: {
  ip: string
  installationId?: string
}): Promise<{ requireAttestation: boolean }> {
  if (!isKnownRegistrationGuardModeValue(process.env.ABUSE_REGISTRATION_GUARD)) {
    console.warn(
      `[RegistrationGuard] ABUSE_REGISTRATION_GUARD="${process.env.ABUSE_REGISTRATION_GUARD}" is unknown → treated as "off". Valid values: on | shadow | off.`
    )
  }

  const mode = parseRegistrationGuardMode(process.env.ABUSE_REGISTRATION_GUARD)
  if (mode === 'off') return { requireAttestation: false }

  const { redisClient } = await import('../lib/redis.js')
  const incr: RegistrationCounterFn = async (key, ttlSeconds) =>
    Number(await redisClient.eval(REG_BURST_LUA, { keys: [key], arguments: [String(ttlSeconds)] }))

  const asn = lookupAsn(asnIndexFromEnv(), opts.ip)
  return makeRegistrationGuard(
    incr,
    mode
  )({
    ...opts,
    asn,
    onObservation: (observation) => {
      console.warn('[RegistrationGuard][shadow]', {
        wouldBlock: !observation.verdict.allowed,
        reason: observation.verdict.reason ?? null,
        wouldRequireAttestation: observation.verdict.requireAttestation,
        counts: observation.counts
      })
    }
  })
}

// The burst path always requires attestation, even when unavailable is allowed.
export function mayWaiveAttestation(
  env: { ABUSE_ATTESTATION_ALLOW_UNATTESTED?: string | undefined },
  opts: { requestedByBurst: boolean }
): boolean {
  if (opts.requestedByBurst) return false
  return (env.ABUSE_ATTESTATION_ALLOW_UNATTESTED ?? '').trim().toLowerCase() === 'on'
}
