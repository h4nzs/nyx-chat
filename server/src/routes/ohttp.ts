// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import express, { type RequestHandler, type Router } from 'express'
import { rateLimit } from 'express-rate-limit'
import { OHTTP_XWING_ACCEPT, encodeOhttpKeyConfigCollection } from '@nyx/shared'
import { OHTTP_CLIENT_TAG, OHTTP_OPS, incCounter } from '../utils/metrics.js'
import { clientRateLimitTag } from '../utils/clientIp.js'
import { signOhttpToken } from '../utils/ohttpToken.js'
import { newJti } from '../utils/jwt.js'
import { safeEqualStrings } from '../utils/validate.js'
import type { OhttpConfig } from '../ohttp/config.js'
import {
  OHTTP_CLIENT_TAG_HEADER,
  OHTTP_INTERNAL_HEADER,
  classifyOhttpClientTag,
  ohttpClientAddress,
  relayClientTag,
  trustedRelayClientTag
} from '../ohttp/clientTag.js'
import {
  createLoopbackDispatcher,
  handleOhttpGateway,
  type OhttpDispatcher
} from '../ohttp/gateway.js'

const OHTTP_REQUEST_TYPE = 'message/ohttp-req'
const OHTTP_RESPONSE_TYPE = 'message/ohttp-res'
const DEFAULT_API_RATE_LIMIT = 120

// Env override exists for the single-IP E2E stack; production keeps 120.
function apiRateLimitPerMinute(): number {
  const parsed = Number(process.env.OHTTP_API_RATE_LIMIT)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_API_RATE_LIMIT
}

export interface OhttpRouterOptions {
  dispatch?: OhttpDispatcher
  relayGuards?: RequestHandler[]
  exposeRelay?: boolean
}

export default function createOhttpRouter(
  config: OhttpConfig,
  options: OhttpRouterOptions = {}
): Router {
  const router = express.Router()
  const port = process.env.PORT ?? '4000'
  const dispatch = options.dispatch ?? createLoopbackDispatcher(`http://127.0.0.1:${port}`)
  const tokenMode = config.tokenMode ?? 'on'
  const relayGuards = tokenMode === 'off' ? (options.relayGuards ?? []) : []
  if (tokenMode === 'off' && relayGuards.length === 0) {
    throw new Error('OHTTP: token mode off requires relayGuards (auth + CSRF)')
  }
  const rawBody = express.raw({ type: () => true, limit: '8mb' })
  const ohttpLimiter = rateLimit({
    windowMs: 60_000,
    limit: apiRateLimitPerMinute(),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => clientRateLimitTag(req)
  })

  router.get('/config', (req, res) => {
    const wantsHybrid = (req.get('accept') ?? '').toLowerCase().includes(OHTTP_XWING_ACCEPT)
    const configs =
      wantsHybrid && config.pqPublicConfigs.length > 0
        ? config.pqPublicConfigs
        : config.publicConfigs
    res.type('application/ohttp-keys')
    res.vary('Accept')
    res.set('Cache-Control', 'no-store')
    res.send(Buffer.from(encodeOhttpKeyConfigCollection(configs)))
    incCounter(OHTTP_OPS, { route: 'config', result: 'ok' })
  })

  const exposeRelay = options.exposeRelay ?? true
  if (!exposeRelay) {
    router.post('/relay', (_req, res) => {
      incCounter(OHTTP_OPS, { route: 'relay', result: 'forbidden' })
      res.status(404).json({ error: 'OHTTP_RELAY_EXTERNAL' })
    })
  }

  if (exposeRelay)
    router.post('/relay', ohttpLimiter, ...relayGuards, rawBody, async (req, res, next) => {
      try {
        const body = req.body
        if (!Buffer.isBuffer(body) || body.length === 0) {
          incCounter(OHTTP_OPS, { route: 'relay', result: 'invalid' })
          res.status(400).json({ error: 'OHTTP_REQUEST_BODY_REQUIRED' })
          return
        }
        const upstreamHeaders: Record<string, string> = { 'content-type': OHTTP_REQUEST_TYPE }
        if (config.internalToken) {
          upstreamHeaders[OHTTP_INTERNAL_HEADER] = config.internalToken
          upstreamHeaders[OHTTP_CLIENT_TAG_HEADER] = relayClientTag(
            config.internalToken,
            ohttpClientAddress(req)
          )
        }
        if (tokenMode === 'off') {
          if (!req.user || !config.internalToken) {
            res.status(401).json({ error: 'OHTTP_RELAY_AUTH_REQUIRED' })
            return
          }
          upstreamHeaders.authorization = `Bearer ${signOhttpToken({
            userId: req.user.id,
            deviceId: req.deviceId,
            jti: newJti()
          })}`
        }
        const upstream = await fetch(config.relayTarget, {
          method: 'POST',
          headers: upstreamHeaders,
          body: new Uint8Array(body).buffer
        })
        const bytes = Buffer.from(await upstream.arrayBuffer())
        incCounter(OHTTP_OPS, { route: 'relay', result: upstream.ok ? 'ok' : 'upstream' })
        res.status(upstream.status).type(OHTTP_RESPONSE_TYPE).send(bytes)
      } catch (error) {
        incCounter(OHTTP_OPS, { route: 'relay', result: 'invalid' })
        next(error)
      }
    })

  router.post('/gateway', ohttpLimiter, rawBody, async (req, res, next) => {
    try {
      const body = req.body
      if (!Buffer.isBuffer(body) || body.length === 0) {
        res.status(400).json({ error: 'OHTTP_REQUEST_BODY_REQUIRED' })
        return
      }
      let injectedAuthorization: string | undefined
      if (tokenMode === 'off') {
        const internal = req.get('x-nyx-ohttp-internal')
        if (
          !config.internalToken ||
          !internal ||
          !safeEqualStrings(internal, config.internalToken)
        ) {
          incCounter(OHTTP_OPS, { route: 'gateway', result: 'forbidden' })
          res.status(403).json({ error: 'OHTTP_GATEWAY_FORBIDDEN' })
          return
        }
        const authorization = req.get('authorization')
        if (!authorization?.startsWith('Bearer ')) {
          incCounter(OHTTP_OPS, { route: 'gateway', result: 'forbidden' })
          res.status(403).json({ error: 'OHTTP_GATEWAY_FORBIDDEN' })
          return
        }
        injectedAuthorization = authorization
      }
      incCounter(OHTTP_CLIENT_TAG, { status: classifyOhttpClientTag(req) })
      const clientTag = trustedRelayClientTag(req)
      const encapsulated = await handleOhttpGateway(
        config,
        new Uint8Array(body),
        dispatch,
        config.allowlist,
        { injectedAuthorization, clientTag }
      )
      incCounter(OHTTP_OPS, { route: 'gateway', result: 'ok' })
      res.type(OHTTP_RESPONSE_TYPE).send(Buffer.from(encapsulated))
    } catch (error) {
      if (error instanceof Error && error.name === 'OhttpError') {
        const unknownKey = error.message.includes('key id')
        incCounter(OHTTP_OPS, { route: 'gateway', result: unknownKey ? 'unknown_key' : 'invalid' })
        res.status(400).json({ error: 'OHTTP_INVALID_REQUEST' })
        return
      }
      incCounter(OHTTP_OPS, { route: 'gateway', result: 'invalid' })
      next(error)
    }
  })

  return router
}
