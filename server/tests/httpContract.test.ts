// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test'
import assert from 'node:assert/strict'

const enabled = process.env.NYX_HTTP_CONTRACT === '1'

test(
  'HTTP contract (opt-in: NYX_HTTP_CONTRACT=1, needs Redis + Postgres)',
  { skip: enabled ? false : 'opt-in: run with NYX_HTTP_CONTRACT=1 and Redis/Postgres running' },
  async (t) => {
    process.env.NODE_ENV ??= 'test'
    process.env.PORT ??= '0'
    process.env.DATABASE_URL ??= 'postgresql://nyx:nyx@127.0.0.1:5432/nyx_contract'
    process.env.REDIS_URL ??= 'redis://127.0.0.1:6379'
    process.env.JWT_SECRET ??= 'contract-jwt-secret'
    process.env.CSRF_SECRET ??= 'contract-csrf-secret'
    process.env.CORS_ORIGIN ??= 'https://app.example.test'
    process.env.PIR_ENABLED = '0'
    process.env.OHTTP_ENABLED = '0'
    process.env.CLIENT_VERSION_REQUIRE_MUTATIONS = '0'
    process.env.COOKIE_DOMAIN = '.example.test'

    const { connectRedis, redisClient } = await import('../src/lib/redis.js')
    await connectRedis()

    const { default: app } = await import('../src/app.js')
    const { prisma } = await import('../src/lib/prisma.js')

    const server = app.listen(0)
    await new Promise<void>((resolve) => server.once('listening', () => resolve()))
    const address = server.address()
    assert.ok(address && typeof address === 'object', 'the server must have a port')
    const base = `http://127.0.0.1:${address.port}`

    try {
      await t.test('security headers are present on the 404 response', async () => {
        const response = await fetch(`${base}/api/__contract_missing`)
        assert.equal(response.status, 404)
        assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
      })

      await t.test('JSON broken → 400 Invalid JSON', async () => {
        const response = await fetch(`${base}/api/auth/login`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-nyx-installation-id': 'contract-installation'
          },
          body: '{"email":'
        })
        assert.equal(response.status, 400)
        assert.deepEqual(await response.json(), { error: 'Invalid JSON' })
      })

      await t.test('POST without CSRF → 403 (CSRF before route)', async () => {
        const response = await fetch(`${base}/api/auth/login`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-nyx-installation-id': 'contract-installation'
          },
          body: JSON.stringify({ email: 'contract@example.test', password: 'x' })
        })
        assert.equal(response.status, 403)
        assert.deepEqual(await response.json(), { error: 'Invalid CSRF token' })
      })

      await t.test('body > 1 MB → 413', async () => {
        const response = await fetch(`${base}/api/auth/login`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-nyx-installation-id': 'contract-installation'
          },
          body: JSON.stringify({
            email: 'contract@example.test',
            password: 'x'.repeat(2 * 1024 * 1024)
          })
        })
        assert.equal(response.status, 413)
      })

      await t.test('/api/csrf-token issues a token + x-csrf-token cookie', async () => {
        const response = await fetch(`${base}/api/csrf-token`, {
          headers: { 'x-nyx-installation-id': 'contract-installation' }
        })
        assert.equal(response.status, 200)
        const body = (await response.json()) as { csrfToken?: string }
        assert.equal(typeof body.csrfToken, 'string')
        assert.ok(body.csrfToken && body.csrfToken.length > 10, 'token must not be empty')
        const cookies = response.headers.get('set-cookie') ?? ''
        assert.match(cookies, /x-csrf-token=/)
        assert.match(
          cookies,
          /Domain=\.example\.test/i,
          `the CSRF cookie must carry Domain: ${cookies}`
        )
      })

      await t.test('OHTTP bearer token rejected outside the allowlist (403)', async () => {
        const { signOhttpToken } = await import('../src/utils/ohttpToken.js')
        const token = signOhttpToken({
          userId: 'contract-ohttp-user',
          deviceId: 'contract-ohttp-device',
          jti: 'contract-ohttp-jti'
        })
        const response = await fetch(`${base}/api/users/me`, {
          headers: { authorization: `Bearer ${token}` }
        })
        assert.equal(response.status, 403)
        assert.deepEqual(await response.json(), { error: 'OHTTP_SCOPE_DENIED' })
      })

      await t.test('foreign origins get no Access-Control-Allow-Origin', async () => {
        const response = await fetch(`${base}/api/__contract_missing`, {
          headers: { origin: 'https://evil.example' }
        })
        const allowOrigin = response.headers.get('access-control-allow-origin')
        assert.ok(
          allowOrigin === null || allowOrigin !== 'https://evil.example',
          `a foreign origin must not be allowed, got: ${allowOrigin}`
        )
      })

      await t.test('general rate limit → 429 (separate bucket per IP)', async () => {
        let status = 0
        for (let i = 0; i < 320; i++) {
          const response = await fetch(`${base}/api/__contract_missing`, {
            headers: { 'cf-connecting-ip': '203.0.113.77' }
          })
          status = response.status
          if (status === 429) break
        }
        assert.equal(status, 429, 'exceeding the general limit must answer 429')
      })
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await prisma.$disconnect()
      if (redisClient.isOpen) await redisClient.quit()
    }
  }
)
