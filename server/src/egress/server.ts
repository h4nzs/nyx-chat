// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { createServer } from 'node:http'
import express from 'express'
import { OHTTP_XWING_ACCEPT, encodeOhttpKeyConfigCollection } from '@nyx/shared'
import { handleOhttpGateway } from '../ohttp/gateway.js'
import { OHTTP_INTERNAL_HEADER } from '../ohttp/clientTag.js'
import { safeEqualStrings } from '../utils/validate.js'
import { loadPreviewEgressConfig } from './config.js'
import { createPreviewDispatcher } from './previewGateway.js'

const DEFAULT_PORT = 4200
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

function readPort(raw: string | undefined): number {
  if (!raw) return DEFAULT_PORT
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`preview egress: invalid EGRESS_PORT (${raw})`)
  }
  return port
}

function createApp() {
  const config = loadPreviewEgressConfig()
  const dispatch = createPreviewDispatcher(config.tokenSecret)
  const app = express()
  app.disable('x-powered-by')

  app.get('/healthz', (_req, res) => {
    res.set('Cache-Control', 'no-store')
    res.json({ ok: true })
  })

  app.get('/config', (req, res) => {
    const wantsHybrid = (req.get('accept') ?? '').toLowerCase().includes(OHTTP_XWING_ACCEPT)
    const configs =
      wantsHybrid && config.pqPublicConfigs.length > 0
        ? config.pqPublicConfigs
        : config.publicConfigs
    res.type('application/ohttp-keys')
    res.vary('Accept')
    res.set('Cache-Control', 'no-store')
    res.send(Buffer.from(encodeOhttpKeyConfigCollection(configs)))
  })

  app.post('/gateway', express.raw({ type: () => true, limit: '8mb' }), async (req, res) => {
    const internal = req.get(OHTTP_INTERNAL_HEADER) ?? ''
    if (!config.internalToken || !safeEqualStrings(internal, config.internalToken)) {
      res.status(403).json({ error: 'PREVIEW_EGRESS_FORBIDDEN' })
      return
    }
    const body = req.body
    if (!Buffer.isBuffer(body) || body.length === 0) {
      res.status(400).json({ error: 'OHTTP_REQUEST_BODY_REQUIRED' })
      return
    }
    try {
      const encapsulated = await handleOhttpGateway(
        config,
        new Uint8Array(body),
        dispatch,
        config.allowlist
      )
      res.status(200).type('message/ohttp-res').send(Buffer.from(encapsulated))
    } catch {
      res.status(400).json({ error: 'OHTTP_INVALID' })
    }
  })

  return app
}

function main(): void {
  const host = (process.env.EGRESS_HOST ?? '127.0.0.1').trim()
  if (!LOOPBACK_HOSTS.has(host) && process.env.EGRESS_ALLOW_PUBLIC_BIND !== '1') {
    throw new Error(
      `preview egress: EGRESS_HOST=${host} is not loopback; bind to the private/WireGuard address ` +
        'and set EGRESS_ALLOW_PUBLIC_BIND=1 only when a firewall restricts the port.'
    )
  }
  const port = readPort(process.env.EGRESS_PORT)
  const app = createApp()
  const server = createServer(app)
  server.listen(port, host, () => {
    console.log(`[preview-egress] listening on http://${host}:${port}`)
  })
  const shutdown = (signal: string) => {
    console.log(`[preview-egress] ${signal} — closing listener`)
    server.close(() => process.exit(0))
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}

try {
  main()
} catch (error) {
  console.error(
    `[preview-egress] failed to start: ${error instanceof Error ? error.message : 'UNKNOWN'}`
  )
  process.exitCode = 1
}
