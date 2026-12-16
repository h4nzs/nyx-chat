// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// RP ID must match the browser origin; never hardcode the production domain.

export interface WebAuthnConfig {
  rpID: string
  origins: string[]
}

const DEFAULT_ORIGIN = 'https://app.nyx.example'

function splitList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
}

function isLoopback(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]' ||
    hostname === '::1'
  )
}

function parseOrigin(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`WEBAUTHN_ORIGIN is not a valid URL: ${raw}`)
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
    throw new Error(`WEBAUTHN_ORIGIN must be https (except localhost): ${raw}`)
  }
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`WEBAUTHN_ORIGIN must be an origin without path/query: ${raw}`)
  }
  return url
}

function normalizedOrigin(url: URL): string {
  return url.origin
}

function commonRpID(hosts: string[]): string {
  const unique = Array.from(new Set(hosts.map((host) => host.toLowerCase())))
  if (unique.length === 1) return unique[0]!

  const labelSets = unique.map((host) => host.split('.').reverse())
  const first = labelSets[0]!
  const common: string[] = []
  for (let index = 0; index < first.length; index += 1) {
    const label = first[index]!
    if (labelSets.every((labels) => labels[index] === label)) common.push(label)
    else break
  }

  if (common.length < 2) {
    throw new Error(
      'Several WebAuthn origins do not share a parent domain; set WEBAUTHN_RP_ID explicitly.'
    )
  }
  return common.reverse().join('.')
}

export function resolveWebAuthnConfig(env: NodeJS.ProcessEnv = process.env): WebAuthnConfig {
  const configured = splitList(env.WEBAUTHN_ORIGIN)
  const cors = splitList(env.CORS_ORIGIN)
  const rawOrigins = configured.length > 0 ? configured : cors.length > 0 ? cors : [DEFAULT_ORIGIN]

  const parsed = rawOrigins.map(parseOrigin)
  const configuredRp = (env.WEBAUTHN_RP_ID ?? '').trim().toLowerCase()

  const hosts = parsed.map((url) => url.hostname.toLowerCase())
  const loopbackHosts = hosts.filter(isLoopback)
  const publicHosts = hosts.filter((host) => !isLoopback(host) && host.includes('.'))
  const hostFallback =
    env.NODE_ENV === 'production'
      ? publicHosts
      : loopbackHosts.length > 0
        ? loopbackHosts
        : publicHosts
  const rpID =
    configuredRp ||
    commonRpID(
      configured.length > 0
        ? parsed.map((url) => url.hostname)
        : hostFallback.length > 0
          ? hostFallback
          : parsed.map((url) => url.hostname)
    )
  if (!rpID || rpID.includes('/') || rpID.includes(':')) {
    throw new Error('WEBAUTHN_RP_ID must be a domain without protocol/port')
  }

  const origins = Array.from(
    new Set(
      parsed
        .filter((url) => {
          const host = url.hostname.toLowerCase()
          return host === rpID || host.endsWith(`.${rpID}`)
        })
        .map(normalizedOrigin)
    )
  )
  if (origins.length === 0) {
    throw new Error(
      `WEBAUTHN_RP_ID (${rpID}) covers none of the configured origins; ` +
        'the RP ID must be that origin domain or its parent domain.'
    )
  }

  return { rpID, origins }
}
