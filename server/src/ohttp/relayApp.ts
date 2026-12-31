// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import express, { type Express, type Request } from 'express'
import { rateLimit } from 'express-rate-limit'
import {
  OHTTP_CLIENT_TAG_HEADER,
  OHTTP_INTERNAL_HEADER,
  ohttpClientAddress,
  relayClientTag
} from './clientTag.js'

const OHTTP_REQUEST_TYPE = 'message/ohttp-req'
const OHTTP_RESPONSE_TYPE = 'message/ohttp-res'
const DEFAULT_MAX_BODY = '8mb'

export interface OhttpRelayOptions {
  gatewayTarget: string
  trustedGatewayHosts?: readonly string[]
  maxBody?: string
  rateLimitPerMinute?: number
  trustedProxies?: readonly string[]
  upstreamTimeoutMs?: number
  internalToken?: string
  // Preview relay: authenticate to the egress gateway without sending the
  // stable IP-derived tag, so the egress cannot link requests from one address.
  forwardClientTag?: boolean
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export function assertLoopbackGateway(
  gatewayTarget: string,
  trustedHosts: readonly string[] = []
): URL {
  let url: URL
  try {
    url = new URL(gatewayTarget)
  } catch {
    throw new Error('OHTTP relay: OHTTP_GATEWAY_TARGET is not a valid URL')
  }
  if (LOOPBACK_HOSTS.has(url.hostname)) return url

  const trusted = trustedHosts.map((host) => host.trim().toLowerCase()).filter(Boolean)
  if (trusted.includes(url.hostname.toLowerCase())) {
    console.warn(
      `[ohttp-relay] trusting a non-loopback gateway: ${url.hostname} ` +
        '(from OHTTP_GATEWAY_TRUSTED_HOSTS — make sure this is an internal network, not a public host).'
    )
    return url
  }

  throw new Error(
    `OHTTP relay: OHTTP_GATEWAY_TARGET must be loopback (got ${url.hostname}). ` +
      'A relay that forwards to another host is an open proxy; add the host to ' +
      'OHTTP_GATEWAY_TRUSTED_HOSTS only if it is a trusted internal network.'
  )
}

export function createOhttpRelayApp(options: OhttpRelayOptions): Express {
  const gateway = assertLoopbackGateway(options.gatewayTarget, options.trustedGatewayHosts)
  const timeoutMs = options.upstreamTimeoutMs ?? 15_000
  const app = express()
  const rawBody = express.raw({ type: () => true, limit: options.maxBody ?? DEFAULT_MAX_BODY })
  const clientAddress = (req: Request): string =>
    ohttpClientAddress(req, { trustedProxies: options.trustedProxies })
  const limiter = rateLimit({
    windowMs: 60_000,
    limit: options.rateLimitPerMinute ?? 120,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) =>
      options.internalToken
        ? relayClientTag(options.internalToken, clientAddress(req))
        : `addr:${clientAddress(req)}`
  })

  app.get('/healthz', (_req, res) => {
    res.json({
      ok: true,
      upstream: `${gateway.hostname}:${gateway.port || '80'}${gateway.pathname}`
    })
  })

  app.post('/relay', limiter, rawBody, async (req, res) => {
    const body = req.body
    if (!Buffer.isBuffer(body) || body.length === 0) {
      res.status(400).json({ error: 'OHTTP_REQUEST_BODY_REQUIRED' })
      return
    }

    const upstreamHeaders: Record<string, string> = { 'content-type': OHTTP_REQUEST_TYPE }
    if (options.internalToken) {
      upstreamHeaders[OHTTP_INTERNAL_HEADER] = options.internalToken
      if (options.forwardClientTag !== false) {
        upstreamHeaders[OHTTP_CLIENT_TAG_HEADER] = relayClientTag(
          options.internalToken,
          clientAddress(req)
        )
      }
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const upstream = await fetch(options.gatewayTarget, {
        method: 'POST',
        headers: upstreamHeaders,
        body: new Uint8Array(body).buffer,
        signal: controller.signal
      })
      const bytes = Buffer.from(await upstream.arrayBuffer())
      res.status(upstream.status).type(OHTTP_RESPONSE_TYPE).send(bytes)
    } catch {
      if (!res.headersSent) res.status(502).json({ error: 'OHTTP_UPSTREAM_FAILED' })
    } finally {
      clearTimeout(timer)
    }
  })

  return app
}
