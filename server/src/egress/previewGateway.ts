// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { OhttpDispatcher } from '../ohttp/gateway.js'
import type { OhttpHeader, OhttpResponse } from '@nyx/shared'
import {
  fetchImagePinned,
  getSecureLinkPreview,
  validateRedirectChain
} from '../utils/secureLinkPreview.js'
import { verifyPreviewToken } from './token.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const MAX_TOKEN_REQUESTS = 8
const TOKEN_WINDOW_MS = 120_000

export interface PreviewEgressDeps {
  getPreview?: typeof getSecureLinkPreview
  validateRedirectChain?: typeof validateRedirectChain
  fetchImage?: typeof fetchImagePinned
  now?: () => number
}

function jsonResponse(
  status: number,
  payload: unknown,
  extraHeaders: OhttpHeader[] = []
): OhttpResponse {
  return {
    status,
    headers: [['content-type', 'application/json'], ['cache-control', 'no-store'], ...extraHeaders],
    content: encoder.encode(JSON.stringify(payload))
  }
}

function readBearer(request: { headers: readonly OhttpHeader[] }): string {
  for (const [name, value] of request.headers) {
    if (name.toLowerCase() !== 'authorization') continue
    if (!value.startsWith('Bearer ')) return ''
    return value.slice('Bearer '.length).trim()
  }
  return ''
}

function parseUrl(body: Uint8Array): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(decoder.decode(body))
  } catch {
    return ''
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return ''
  const url = (parsed as Record<string, unknown>).url
  return typeof url === 'string' ? url.trim() : ''
}

// Per-token, in-memory cap: a token can fetch metadata + one image, with a few
// retries; replaying it cannot turn the egress into an open proxy.
function createTokenLimiter(now: () => number) {
  const buckets = new Map<string, { count: number; resetAt: number }>()
  return (jti: string): boolean => {
    const current = now()
    if (buckets.size > 4096) {
      for (const [key, bucket] of buckets) {
        if (bucket.resetAt <= current) buckets.delete(key)
      }
    }
    const bucket = buckets.get(jti)
    if (!bucket || bucket.resetAt <= current) {
      buckets.set(jti, { count: 1, resetAt: current + TOKEN_WINDOW_MS })
      return true
    }
    if (bucket.count >= MAX_TOKEN_REQUESTS) return false
    bucket.count += 1
    return true
  }
}

export function createPreviewDispatcher(
  tokenSecret: string,
  deps: PreviewEgressDeps = {}
): OhttpDispatcher {
  const getPreview = deps.getPreview ?? getSecureLinkPreview
  const resolveRedirects = deps.validateRedirectChain ?? validateRedirectChain
  const fetchImage = deps.fetchImage ?? fetchImagePinned
  const allowTokenRequest = createTokenLimiter(deps.now ?? Date.now)

  return async (request) => {
    const method = request.method.toUpperCase()
    const pathname = request.path.split('?')[0] ?? ''

    const token = readBearer(request)
    const claims = token ? verifyPreviewToken(token, tokenSecret, (deps.now ?? Date.now)()) : null
    if (!claims) return jsonResponse(401, { error: 'PREVIEW_TOKEN_INVALID' })
    if (!allowTokenRequest(claims.jti)) return jsonResponse(429, { error: 'PREVIEW_RATE_LIMITED' })

    if (method !== 'POST' || (pathname !== '/api/previews' && pathname !== '/api/previews/image')) {
      return jsonResponse(404, { error: 'PREVIEW_NOT_FOUND' })
    }

    const url = parseUrl(request.content)
    if (!url) return jsonResponse(400, { error: 'URL is required' })

    if (pathname === '/api/previews') {
      try {
        const preview = await getPreview(url)
        return jsonResponse(200, preview)
      } catch {
        return jsonResponse(400, {
          error: 'Failed to extract link preview. Target site is protected or unreachable.'
        })
      }
    }

    try {
      const safeUrl = await resolveRedirects(url)
      const image = await fetchImage(safeUrl)
      return {
        status: 200,
        headers: [
          ['content-type', image.contentType],
          ['cache-control', 'no-store']
        ],
        content: new Uint8Array(image.body)
      }
    } catch {
      return jsonResponse(400, { error: 'Could not fetch preview image' })
    }
  }
}
