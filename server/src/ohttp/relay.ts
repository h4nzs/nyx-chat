// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { createServer } from 'node:http'
import { createOhttpRelayApp } from './relayApp.js'
import { invalidTrustedProxyReason } from './clientTag.js'

const DEFAULT_PORT = 4100
const LOOPBACK_BINDS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

function readPort(raw: string | undefined): number {
  if (!raw) return DEFAULT_PORT
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`OHTTP relay: invalid OHTTP_RELAY_PORT (${raw})`)
  }
  return port
}

function main(): void {
  const gatewayTarget = (process.env.OHTTP_GATEWAY_TARGET ?? '').trim()
  if (!gatewayTarget) {
    throw new Error(
      'OHTTP relay: OHTTP_GATEWAY_TARGET is required (e.g. http://127.0.0.1:4000/api/ohttp/gateway)'
    )
  }
  const gatewayHost = (() => {
    try {
      return new URL(gatewayTarget).hostname.replace(/^\[|\]$/g, '')
    } catch {
      return ''
    }
  })()
  const gatewayOnLoopback = LOOPBACK_BINDS.has(gatewayHost)
  if (process.env.OHTTP_TOKEN_MODE === 'off') {
    throw new Error(
      'OHTTP relay: OHTTP_TOKEN_MODE=off is not supported by the standalone relay process ' +
        '(the relay has no session/DB to mint a token). Use mode "on".'
    )
  }

  const host = (process.env.OHTTP_RELAY_HOST ?? '127.0.0.1').trim()
  if (!LOOPBACK_BINDS.has(host)) {
    if (process.env.OHTTP_RELAY_ALLOW_PUBLIC_BIND !== '1') {
      throw new Error(
        `OHTTP relay: OHTTP_RELAY_HOST=${host} is not loopback. Expose it through a reverse proxy, ` +
          'or set OHTTP_RELAY_ALLOW_PUBLIC_BIND=1 if a wide bind is deliberate (Docker).'
      )
    }
    console.warn(
      `[ohttp-relay] WARNING: binding to ${host} (not loopback). Make sure a firewall/network ` +
        'namespace limits it, because the relay has no authentication and logs no IP.'
    )
  }
  const port = readPort(process.env.OHTTP_RELAY_PORT)

  const trustedGatewayHosts = (process.env.OHTTP_GATEWAY_TRUSTED_HOSTS ?? '')
    .split(',')
    .map((host) => host.trim())
    .filter(Boolean)

  const internalToken = (process.env.OHTTP_INTERNAL_TOKEN ?? '').trim()
  if (internalToken && internalToken.length < 32) {
    throw new Error('OHTTP relay: OHTTP_INTERNAL_TOKEN must be at least 32 characters')
  }
  if (!internalToken) {
    console.warn(
      '[ohttp-relay] OHTTP_INTERNAL_TOKEN is empty: the client tag is not sent, so ' +
        'the API rate limit for anonymous OHTTP traffic (KT proof) becomes one shared bucket.'
    )
  }

  const trustedProxies = (process.env.OHTTP_TRUSTED_PROXIES ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  for (const entry of trustedProxies) {
    const reason = invalidTrustedProxyReason(entry)
    if (reason) {
      console.warn(
        `[ohttp-relay] OHTTP_TRUSTED_PROXIES: entry "${entry}" ignored (${reason}) — ` +
          'that hop is NOT trusted, so client headers from it are ignored.'
      )
    }
  }
  if (trustedProxies.length === 0) {
    if (gatewayOnLoopback) {
      console.log(
        '[ohttp-relay] OHTTP_TRUSTED_PROXIES is empty: correct for selfhost (nginx → relay over loopback). ' +
          'Fill it only if nginx is on the container network.'
      )
    } else {
      console.warn(
        '[ohttp-relay] OHTTP_TRUSTED_PROXIES is empty while the gateway target is not loopback: ' +
          'set the nginx address/CIDR (IPv4 or IPv6), otherwise every client shares the nginx address tag.'
      )
    }
  }

  const app = createOhttpRelayApp({
    gatewayTarget,
    trustedGatewayHosts,
    trustedProxies: trustedProxies.length > 0 ? trustedProxies : undefined,
    internalToken: internalToken || undefined,
    forwardClientTag: process.env.OHTTP_FORWARD_CLIENT_TAG !== '0',
    maxBody: process.env.OHTTP_RELAY_MAX_BODY,
    rateLimitPerMinute: process.env.OHTTP_RELAY_RATE_LIMIT
      ? Number(process.env.OHTTP_RELAY_RATE_LIMIT)
      : undefined
  })

  const server = createServer(app)
  server.listen(port, host, () => {
    console.log(`[ohttp-relay] listening on http://${host}:${port} → ${gatewayTarget}`)
  })

  const shutdown = (signal: string) => {
    console.log(`[ohttp-relay] ${signal} — closing listener`)
    server.close(() => process.exit(0))
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}

try {
  main()
} catch (error) {
  console.error(
    `[ohttp-relay] failed to start: ${error instanceof Error ? error.message : 'UNKNOWN'}`
  )
  process.exitCode = 1
}
