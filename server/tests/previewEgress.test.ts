// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { generateOhttpKeyPair } from '@nyx/shared'
import { createOhttpRelayApp } from '../src/ohttp/relayApp.js'
import { loadPreviewEgressConfig } from '../src/egress/config.js'
import { createPreviewDispatcher } from '../src/egress/previewGateway.js'
import { PREVIEW_TOKEN_TTL_SEC, signPreviewToken, verifyPreviewToken } from '../src/egress/token.js'

const SECRET = 's'.repeat(48)
const TOKEN = 'p'.repeat(48)
const encoder = new TextEncoder()
const decoder = new TextDecoder()

function request(path: string, body: unknown, token = signPreviewToken(SECRET), method = 'POST') {
  return {
    method,
    scheme: 'https',
    authority: 'api.nyx.example',
    path,
    headers: [
      ['content-type', 'application/json'],
      ['authorization', `Bearer ${token}`]
    ] as [string, string][],
    content: encoder.encode(JSON.stringify(body))
  }
}

test('preview token is account-free, short-lived and tamper-evident', () => {
  const now = 1_800_000_000_000
  const token = signPreviewToken(SECRET, now, 'jti-preview-1')
  const claims = verifyPreviewToken(token, SECRET, now)
  assert.ok(claims)
  assert.equal(claims.jti, 'jti-preview-1')
  assert.equal(claims.exp - claims.iat, PREVIEW_TOKEN_TTL_SEC)
  const payload = JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString('utf8'))
  assert.deepEqual(Object.keys(payload).sort(), ['exp', 'iat', 'jti'])
  assert.equal('id' in payload || 'sub' in payload || 'deviceId' in payload, false)
  assert.equal(verifyPreviewToken(token, 'x'.repeat(48), now), null)
  assert.equal(verifyPreviewToken(`${token}x`, SECRET, now), null)
  assert.equal(verifyPreviewToken(token, SECRET, now + PREVIEW_TOKEN_TTL_SEC * 1000), null)
})

test('preview egress config rejects missing secrets/keys and uses the preview allowlist', async () => {
  assert.throws(() => loadPreviewEgressConfig({}), /PREVIEW_TOKEN_SECRET/)
  const p256 = await generateOhttpKeyPair()
  const base = {
    PREVIEW_TOKEN_SECRET: SECRET,
    PREVIEW_OHTTP_INTERNAL_TOKEN: TOKEN,
    PREVIEW_OHTTP_PRIVATE_KEY: Buffer.from(p256.privateKey).toString('base64url'),
    PREVIEW_OHTTP_PUBLIC_KEY: Buffer.from(p256.publicKey).toString('base64url')
  }
  assert.throws(
    () => loadPreviewEgressConfig({ ...base, PREVIEW_OHTTP_INTERNAL_TOKEN: 'short' }),
    /PREVIEW_OHTTP_INTERNAL_TOKEN/
  )
  const config = loadPreviewEgressConfig(base)
  assert.equal(config.keys.length, 1)
  assert.equal(config.allowlist?.length, 2)
  assert.ok(config.allowlist?.some((rule) => rule.path.test('/api/previews')))
  assert.ok(config.allowlist?.some((rule) => rule.path.test('/api/previews/image')))
  assert.equal(
    config.allowlist?.some((rule) => rule.path.test('/api/messages')),
    false
  )
})

test('preview dispatcher fetches metadata and image only with a valid token', async () => {
  const calls: string[] = []
  const dispatcher = createPreviewDispatcher(SECRET, {
    getPreview: async (url) => {
      calls.push(`preview:${url}`)
      return {
        url,
        title: 'Signal Blog',
        description: 'Privacy',
        siteName: 'Signal',
        image: 'https://cdn.signal.org/cover.png'
      }
    },
    validateRedirectChain: async (url) => {
      calls.push(`redirect:${url}`)
      return url
    },
    fetchImage: async (url) => {
      calls.push(`image:${url}`)
      return { contentType: 'image/png', body: Buffer.from([1, 2, 3]) }
    }
  })

  const metadata = await dispatcher(request('/api/previews', { url: 'https://signal.org/blog' }))
  assert.equal(metadata.status, 200)
  assert.equal(JSON.parse(decoder.decode(metadata.content)).title, 'Signal Blog')

  const image = await dispatcher(
    request('/api/previews/image', { url: 'https://cdn.signal.org/cover.png' })
  )
  assert.equal(image.status, 200)
  assert.deepEqual(image.headers.find(([name]) => name === 'content-type')?.[1], 'image/png')
  assert.deepEqual([...image.content], [1, 2, 3])
  assert.deepEqual(calls, [
    'preview:https://signal.org/blog',
    'redirect:https://cdn.signal.org/cover.png',
    'image:https://cdn.signal.org/cover.png'
  ])
})

test('preview dispatcher rejects missing tokens, wrong paths and excess requests', async () => {
  let fetched = 0
  let now = 1_800_000_000_000
  const dispatcher = createPreviewDispatcher(SECRET, {
    getPreview: async (url) => {
      fetched += 1
      return { url, title: 'T', description: '', siteName: '', image: null }
    },
    validateRedirectChain: async (url) => url,
    fetchImage: async () => ({ contentType: 'image/png', body: Buffer.from([1]) }),
    now: () => now
  })
  const token = signPreviewToken(SECRET, now, 'jti-rate-limit')

  const noToken = await dispatcher({
    ...request('/api/previews', { url: 'https://signal.org/blog' }),
    headers: []
  })
  assert.equal(noToken.status, 401)
  assert.equal(fetched, 0)

  const wrongMethod = await dispatcher(
    request('/api/previews/image', { url: 'https://signal.org/blog' }, token, 'GET')
  )
  assert.equal(wrongMethod.status, 404)

  for (let i = 0; i < 6; i += 1) {
    const ok = await dispatcher(request('/api/previews', { url: 'https://signal.org/blog' }, token))
    assert.equal(ok.status, 200)
  }
  // The GET counted as one of the 8 allowed requests; one more succeeds, then
  // the bucket is exhausted.
  const eighth = await dispatcher(
    request('/api/previews', { url: 'https://signal.org/blog' }, token)
  )
  assert.equal(eighth.status, 200)
  const limited = await dispatcher(
    request('/api/previews', { url: 'https://signal.org/blog' }, token)
  )
  assert.equal(limited.status, 429)
  now += PREVIEW_TOKEN_TTL_SEC * 1000
  const nextToken = signPreviewToken(SECRET, now, 'jti-rate-limit-2')
  const fresh = await dispatcher(
    request('/api/previews', { url: 'https://signal.org/blog' }, nextToken)
  )
  assert.equal(fresh.status, 200)
})

test('preview relay authenticates to egress without forwarding the client tag', async () => {
  const seen: Array<Record<string, string | string[] | undefined>> = []
  const upstream = createServer((req, res) => {
    seen.push(req.headers)
    res.writeHead(200, { 'content-type': 'message/ohttp-res' })
    res.end(Buffer.from([1, 2]))
  })
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const upstreamPort = (upstream.address() as AddressInfo).port
  const relayApp = createOhttpRelayApp({
    gatewayTarget: `http://127.0.0.1:${upstreamPort}/gateway`,
    internalToken: TOKEN,
    forwardClientTag: false,
    rateLimitPerMinute: 100
  })
  const relay = createServer(relayApp)
  await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve))
  const relayPort = (relay.address() as AddressInfo).port
  try {
    const response = await fetch(`http://127.0.0.1:${relayPort}/relay`, {
      method: 'POST',
      body: Buffer.from([9])
    })
    assert.equal(response.status, 200)
    assert.equal(seen.length, 1)
    assert.equal(seen[0]?.['x-nyx-ohttp-internal'], TOKEN)
    assert.equal(seen[0]?.['x-nyx-ohttp-client-tag'], undefined)
  } finally {
    await new Promise<void>((resolve) => relay.close(() => resolve()))
    await new Promise<void>((resolve) => upstream.close(() => resolve()))
  }
})
