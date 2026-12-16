// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import {
  parseRegistrationGuardMode,
  isKnownRegistrationGuardModeValue
} from './registrationGuard.js'
import { adminCleanupConfigWarnings } from './adminCleanupAuth.js'

export interface AbuseGuardEnv {
  ABUSE_REGISTRATION_GUARD?: string | undefined
  ABUSE_REQUIRE_ATTESTATION?: string | undefined
  ABUSE_ATTESTATION_ALLOW_UNVERIFIED_CHAIN?: string | undefined
  ABUSE_ATTESTATION_ALLOW_NONE?: string | undefined
  ABUSE_ATTESTATION_ALLOW_UNATTESTED?: string | undefined
  ABUSE_ATTESTATION_ROOTS?: string | undefined
  ABUSE_ATTESTATION_ROOTS_FILE?: string | undefined
  ADMIN_CLEANUP_SECRET?: string | undefined
  ADMIN_CLEANUP_IP_ALLOWLIST?: string | undefined
  CHAT_SECRET?: string | undefined
  NODE_ENV?: string | undefined
}

export interface AbuseGuardState {
  guard: 'registration' | 'attestation'
  enabled: 0 | 1
  mode: string
}

export function abuseGuardStates(env: AbuseGuardEnv): AbuseGuardState[] {
  const rawGuard = env.ABUSE_REGISTRATION_GUARD
  const known = isKnownRegistrationGuardModeValue(rawGuard)
  const guardMode = known ? parseRegistrationGuardMode(rawGuard) : 'off'

  const rawAttestation = (env.ABUSE_REQUIRE_ATTESTATION ?? '').trim().toLowerCase()
  const attestationMode = rawAttestation === '' ? 'off' : rawAttestation

  return [
    { guard: 'registration', enabled: guardMode === 'on' ? 1 : 0, mode: guardMode },
    { guard: 'attestation', enabled: attestationMode === 'on' ? 1 : 0, mode: attestationMode }
  ]
}

export function startupWarnings(env: AbuseGuardEnv): string[] {
  const warnings: string[] = []
  const isProd = env.NODE_ENV === 'production'

  const rawGuard = env.ABUSE_REGISTRATION_GUARD
  if (!isKnownRegistrationGuardModeValue(rawGuard)) {
    warnings.push(
      `ABUSE_REGISTRATION_GUARD="${rawGuard ?? ''}" is not a known value → treated as "off". Valid values: on | shadow | off.`
    )
  }
  const guardMode = isKnownRegistrationGuardModeValue(rawGuard)
    ? parseRegistrationGuardMode(rawGuard)
    : 'off'

  if (isProd) {
    if (guardMode === 'off') {
      warnings.push(
        'ABUSE_REGISTRATION_GUARD is not on in production: there is no registration burst limit per IP/install/ASN. Set `on` (or `shadow` first to measure) — checklist docs/10 §10.16, env table §10.6.'
      )
    } else if (guardMode === 'shadow') {
      warnings.push(
        'ABUSE_REGISTRATION_GUARD=shadow: the guard only MEASURES, it blocks nobody. Schedule the switch to `on` after large-NAT false positives are measured.'
      )
    }
    if ((env.ABUSE_REQUIRE_ATTESTATION ?? '').trim().toLowerCase() !== 'on') {
      warnings.push(
        'ABUSE_REQUIRE_ATTESTATION is not on in production: new accounts do not require device attestation. Attestation is still triggered by the per-ASN sybil burst heuristic when ASN_DB_FILE is set.'
      )
    }
  }

  const attestationOn = (env.ABUSE_REQUIRE_ATTESTATION ?? '').trim().toLowerCase() === 'on'
  if (attestationOn) {
    if ((env.ABUSE_ATTESTATION_ALLOW_UNVERIFIED_CHAIN ?? '').trim().toLowerCase() === 'on') {
      warnings.push(
        'ABUSE_ATTESTATION_ALLOW_UNVERIFIED_CHAIN=on: attestation chain verification is DISABLED. Any self-signed certificate can enter the "hardware" tier. Set `off` + pin the vendor root in ABUSE_ATTESTATION_ROOTS_FILE (docs/10 §10.16).'
      )
    } else if (
      !(env.ABUSE_ATTESTATION_ROOTS ?? '').trim() &&
      !(env.ABUSE_ATTESTATION_ROOTS_FILE ?? '').trim()
    ) {
      warnings.push(
        'Attestation chains are checked strictly but no root is pinned yet: real device chains whose `x5c` stops at an intermediate (TPM/Apple/YubiKey) will be rejected. Fill ABUSE_ATTESTATION_ROOTS_FILE with the vendor roots (docs/10 §10.16).'
      )
    }

    if ((env.ABUSE_ATTESTATION_ALLOW_NONE ?? '').trim().toLowerCase() === 'on') {
      warnings.push(
        'ABUSE_ATTESTATION_ALLOW_NONE=on: registration accepts `none` attestation (synced passkey) — the gate no longer proves hardware, only a UV authenticator. Accounts through this path are created with isVerified=false; sybil resistance depends on Turnstile + ABUSE_REGISTRATION_GUARD (docs/10 §10.16). Do not forget to add `none` to ABUSE_ATTESTATION_FORMATS.'
      )
    }

    if ((env.ABUSE_ATTESTATION_ALLOW_UNATTESTED ?? '').trim().toLowerCase() === 'on') {
      warnings.push(
        'ABUSE_ATTESTATION_ALLOW_UNATTESTED=on: a device without an authenticator may register without proof. Those accounts are isVerified=false (upload & broad search stay closed) and the per-ASN sybil burst path can NOT use them. Sybil resistance depends on Turnstile + ABUSE_REGISTRATION_GUARD (docs/10 §10.16).'
      )
    }
  }

  warnings.push(
    ...adminCleanupConfigWarnings({
      cleanupSecret: env.ADMIN_CLEANUP_SECRET,
      chatSecret: env.CHAT_SECRET,
      ipAllowlist: env.ADMIN_CLEANUP_IP_ALLOWLIST,
      nodeEnv: env.NODE_ENV
    })
  )

  return warnings
}
