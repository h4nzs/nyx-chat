// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import {
  OhttpError,
  decapsulateOhttpRequest,
  isOhttpSealedPath,
  isOhttpTargetAllowed,
  ohttpBodyLimitFor,
  sanitizeOhttpForwardHeaders,
  type OhttpAllowRule,
  type OhttpHeader,
  type OhttpRequest,
  type OhttpResponse
} from '@nyx/shared'
import { OHTTP_CLIENT_TAG_HEADER, OHTTP_INTERNAL_HEADER } from './clientTag.js'
import type { OhttpConfig } from './config.js'

export type OhttpDispatcher = (request: OhttpRequest) => Promise<OhttpResponse>

const encoder = new TextEncoder()

const DROP_RESPONSE_HEADERS = new Set([
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive'
])

function jsonResponse(status: number, payload: Record<string, unknown>): OhttpResponse {
  return {
    status,
    headers: [['content-type', 'application/json']],
    content: encoder.encode(JSON.stringify(payload))
  }
}

export function createLoopbackDispatcher(baseUrl: string): OhttpDispatcher {
  const base = baseUrl.replace(/\/$/, '')
  return async (request) => {
    const headers = new Headers()
    for (const [name, value] of sanitizeOhttpForwardHeaders(request.headers as OhttpHeader[])) {
      headers.set(name, value)
    }
    const response = await fetch(`${base}${request.path}`, {
      method: request.method,
      headers,
      body:
        request.method === 'GET' || request.method === 'HEAD'
          ? undefined
          : new Uint8Array(request.content).buffer
    })
    const responseHeaders: OhttpHeader[] = []
    response.headers.forEach((value, name) => {
      if (!DROP_RESPONSE_HEADERS.has(name.toLowerCase())) responseHeaders.push([name, value])
    })
    return {
      status: response.status,
      headers: responseHeaders,
      content: new Uint8Array(await response.arrayBuffer())
    }
  }
}

export async function handleOhttpGateway(
  config: OhttpConfig,
  encapsulatedRequest: Uint8Array,
  dispatch: OhttpDispatcher,
  allowlist?: readonly OhttpAllowRule[],
  options: {
    injectedAuthorization?: string
    clientTag?: string
  } = {}
): Promise<Uint8Array> {
  const keyId = encapsulatedRequest[0]
  const slot = config.keys.find((key) => key.keyId === keyId)
  if (!slot) throw new OhttpError('ohttp: unknown key id')

  const sealed = await decapsulateOhttpRequest({
    keyId: slot.keyId,
    privateKey: slot.privateKey,
    encapsulatedRequest
  })

  if (!isOhttpTargetAllowed(sealed.request.method, sealed.request.path, allowlist)) {
    return sealed.sealResponse(jsonResponse(403, { error: 'OHTTP_TARGET_NOT_ALLOWED' }))
  }

  const bodyLimit = ohttpBodyLimitFor(sealed.request.path)
  if (bodyLimit !== null && sealed.request.content.length > bodyLimit) {
    return sealed.sealResponse(jsonResponse(413, { error: 'OHTTP_BODY_TOO_LARGE' }))
  }

  const sanitizedHeaders = sanitizeOhttpForwardHeaders(sealed.request.headers).filter(([name]) => {
    const lower = name.toLowerCase()
    return lower !== OHTTP_INTERNAL_HEADER && lower !== OHTTP_CLIENT_TAG_HEADER
  })
  const forwardHeaders = [...sanitizedHeaders]
  if (options.injectedAuthorization && !isOhttpSealedPath(sealed.request.path)) {
    for (let index = forwardHeaders.length - 1; index >= 0; index--) {
      const lower = forwardHeaders[index]![0].toLowerCase()
      if (lower === 'authorization' || lower === 'cookie') forwardHeaders.splice(index, 1)
    }
    forwardHeaders.push(['authorization', options.injectedAuthorization])
  }
  // Sealed mailbox routes must not receive the relay's stable IP-derived tag.
  // The relay still rate-limits by address; the API uses per-tag/PP limits.
  if (options.clientTag && config.internalToken && !isOhttpSealedPath(sealed.request.path)) {
    forwardHeaders.push(
      [OHTTP_INTERNAL_HEADER, config.internalToken],
      [OHTTP_CLIENT_TAG_HEADER, options.clientTag]
    )
  }
  const request: OhttpRequest = {
    ...sealed.request,
    headers: forwardHeaders
  }

  let response: OhttpResponse
  try {
    response = await dispatch(request)
  } catch {
    response = jsonResponse(502, { error: 'OHTTP_UPSTREAM_FAILED' })
  }
  return sealed.sealResponse(response)
}
