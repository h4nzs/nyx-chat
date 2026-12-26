// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFileSync } from 'node:fs'

import { assertLoopbackGateway, createOhttpRelayApp } from '../src/ohttp/relayApp.js'

interface Captured {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: Buffer
}

async function withServer<T>(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  fn: (baseUrl: string, captured: Captured[]) => Promise<T>
): Promise<T> {
  const captured: Captured[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      captured.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks)
      })
      handler(req, res)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  try {
    return await fn(`http://127.0.0.1:${port}`, captured)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

async function withRelay<T>(
  gatewayTarget: string,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const app = createOhttpRelayApp({ gatewayTarget, rateLimitPerMinute: 1_000 })
  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  try {
    return await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

test('relay: forwards envelope bytes as-is + does NOT forward client headers', async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'message/ohttp-res' })
      res.end(Buffer.from([0x01, 0x02, 0x03]))
    },
    async (gatewayUrl, captured) => {
      await withRelay(gatewayUrl, async (relayUrl) => {
        const payload = Buffer.from([0xde, 0xad, 0xbe, 0xef])
        const response = await fetch(`${relayUrl}/relay`, {
          method: 'POST',
          headers: {
            'content-type': 'application/octet-stream',
            cookie: 'at=secret; rt=secret',
            authorization: 'Bearer token-palsu',
            'x-forwarded-for': '203.0.113.99',
            'user-agent': 'nyx-test-agent'
          },
          body: payload
        })

        assert.equal(response.status, 200)
        assert.equal(response.headers.get('content-type'), 'message/ohttp-res')
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from([0x01, 0x02, 0x03]))

        assert.equal(captured.length, 1)
        const seen = captured[0]!
        assert.equal(seen.method, 'POST')
        assert.deepEqual(seen.body, payload, 'amplop identik byte-per-byte')
        assert.equal(
          seen.headers['content-type'],
          'message/ohttp-req',
          "relay content-type, not the client's"
        )
        for (const forbidden of ['cookie', 'authorization', 'x-forwarded-for']) {
          assert.equal(
            seen.headers[forbidden],
            undefined,
            `header ${forbidden} must not be forwarded`
          )
        }
        assert.notEqual(seen.headers['user-agent'], 'nyx-test-agent', 'client UA is not forwarded')
      })
    }
  )
})

test('relay: the gateway status is forwarded (not always 200)', async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'OHTTP_BODY_TOO_LARGE' }))
    },
    async (gatewayUrl) => {
      await withRelay(gatewayUrl, async (relayUrl) => {
        const response = await fetch(`${relayUrl}/relay`, {
          method: 'POST',
          body: Buffer.from([1])
        })
        assert.equal(response.status, 429)
        assert.match(await response.text(), /OHTTP_BODY_TOO_LARGE/)
      })
    }
  )
})

test('relay: empty body rejected before touching the gateway', async () => {
  await withServer(
    (_req, res) => res.end('should-not-be-called'),
    async (gatewayUrl, captured) => {
      await withRelay(gatewayUrl, async (relayUrl) => {
        const response = await fetch(`${relayUrl}/relay`, { method: 'POST' })
        assert.equal(response.status, 400)
        assert.equal(captured.length, 0, 'the gateway is not called for an empty body')
      })
    }
  )
})

test('relay: upstream failure = 502 without leaking internal details', async () => {
  await withRelay('http://127.0.0.1:1', async (relayUrl) => {
    const response = await fetch(`${relayUrl}/relay`, {
      method: 'POST',
      body: Buffer.from([1, 2, 3])
    })
    assert.equal(response.status, 502)
    const text = await response.text()
    assert.match(text, /OHTTP_UPSTREAM_FAILED/)
    assert.doesNotMatch(text, /127\.0\.0\.1|ECONNREFUSED|port/i, 'internal details must not leak')
  })
})

test('relay: healthz exists and does not touch upstream', async () => {
  await withServer(
    (_req, res) => res.end('nope'),
    async (gatewayUrl, captured) => {
      await withRelay(gatewayUrl, async (relayUrl) => {
        const response = await fetch(`${relayUrl}/healthz`)
        assert.equal(response.status, 200)
        const body = (await response.json()) as { ok: boolean; upstream: string }
        assert.equal(body.ok, true)
        assert.match(body.upstream, /127\.0\.0\.1/, 'status names the target without secrets')
        assert.equal(captured.length, 0)
      })
    }
  )
})

test('relay: per-IP limit applies at the relay and separates client IPs', async () => {
  await withServer(
    (_req, res) => res.end('ok'),
    async (gatewayUrl) => {
      const app = createOhttpRelayApp({ gatewayTarget: gatewayUrl, rateLimitPerMinute: 1 })
      const server = createServer(app)
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const { port } = server.address() as AddressInfo
      try {
        const base = `http://127.0.0.1:${port}`
        const request = (ip: string) =>
          fetch(`${base}/relay`, {
            method: 'POST',
            headers: { 'cf-connecting-ip': ip },
            body: Buffer.from([1, 2, 3])
          })
        assert.equal((await request('203.0.113.10')).status, 200)
        assert.equal((await request('203.0.113.10')).status, 429)
        assert.equal((await request('203.0.113.11')).status, 200)
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    }
  )
})

test('relay: a non-loopback target is rejected at start (not an open proxy)', () => {
  assert.throws(() => assertLoopbackGateway('https://example.com/gateway'), /must be loopback/)
  assert.throws(() => assertLoopbackGateway('not-a-url'), /is not a valid URL/)
  assert.throws(
    () => createOhttpRelayApp({ gatewayTarget: 'http://10.0.0.5:4000/gw' }),
    /must be loopback/
  )
  assert.equal(assertLoopbackGateway('http://127.0.0.1:4000/api/ohttp/gateway').port, '4000')
  assert.equal(assertLoopbackGateway('http://localhost:4101/relay').hostname, 'localhost')
})

test('nginx strips session cookies before forwarding to the OHTTP relay', () => {
  const conf = readFileSync(new URL('../../ops/nginx/nyx.conf', import.meta.url), 'utf8')
  const blocks = [...conf.matchAll(/location = \/api\/ohttp\/relay \{([\s\S]*?)\n    \}/g)].map(
    (match) => match[1] ?? ''
  )
  assert.equal(blocks.length, 2)
  for (const block of blocks) {
    assert.match(block, /proxy_set_header Cookie "";/)
  }
})

test('relay: the Docker host is trusted only when named explicitly', () => {
  assert.throws(
    () => assertLoopbackGateway('http://server:4000/api/ohttp/gateway'),
    /must be loopback/
  )

  assert.equal(
    assertLoopbackGateway('http://server:4000/api/ohttp/gateway', ['server']).hostname,
    'server'
  )
  assert.throws(
    () => assertLoopbackGateway('http://evil.internal:4000/gw', ['server']),
    /must be loopback/
  )
  assert.equal(assertLoopbackGateway('http://SERVER:4000/gw', ['  ', 'Server']).hostname, 'server')
})
