// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 B] `POST /api/keys/upload-otpk` over real HTTP.
 *
 * Proves the route stores one page per request, answers 200 when the same page
 * is uploaded again, answers 200 (not 500) when two uploads race on the unique
 * `(deviceId, startKeyId)`, and rejects a page whose ids are not consecutive.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import jwt from 'jsonwebtoken'

import { env } from '../src/config.js'
import { prisma } from '../src/lib/prisma.js'
import { redisClient } from '../src/lib/redis.js'

const DEVICE_ID = 'device-1'
const KEY_BYTES = 1216

function pageBody (startKeyId: number, count: number) {
  return {
    keys: Array.from({ length: count }, (_, i) => ({
      keyId: startKeyId + i,
      pqPublicKey: Buffer.alloc(KEY_BYTES, (startKeyId + i) % 255).toString('base64url'),
    })),
  }
}

test('[B] upload-otpk stores one page and treats a retry as success', async () => {
  const stored: Array<{ deviceId: string; startKeyId: number; endKeyId: number }> = []
  const page = prisma.preKeyPage as unknown as Record<string, unknown>
  const user = prisma.user as unknown as Record<string, unknown>
  const redis = redisClient as unknown as Record<string, unknown>

  const originals = {
    findFirst: page.findFirst,
    create: page.create,
    userFindUnique: user.findUnique,
    redisGet: redis.get,
    redisSetEx: redis.setEx,
  }

  type OverlapWhere = {
    deviceId: string
    startKeyId: { lte: number }
    endKeyId: { gte: number }
  }
  const overlapFindFirst = async ({ where }: { where: OverlapWhere }) =>
    stored.find((row) =>
      row.deviceId === where.deviceId &&
      row.startKeyId <= where.startKeyId.lte &&
      row.endKeyId >= where.endKeyId.gte) ?? null
  page.findFirst = overlapFindFirst
  page.create = async ({ data }: { data: { deviceId: string; startKeyId: number; endKeyId: number } }) => {
    if (stored.some((row) => row.deviceId === data.deviceId && row.startKeyId === data.startKeyId)) {
      throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
    }
    stored.push({ deviceId: data.deviceId, startKeyId: data.startKeyId, endKeyId: data.endKeyId })
    return data
  }
  user.findUnique = async () => ({ bannedAt: null, banReason: null })
  redis.get = async () => null
  redis.setEx = async () => 'OK'

  const app = express()
  app.use(express.json())
  const { default: keysRouter } = await import('../src/routes/keys.js')
  app.use('/api/keys', keysRouter)
  // Same contract as the real ApiError middleware: `status` wins over 500.
  app.use((err: { status?: number; message?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.status ?? 500).json({ error: err.message })
  })

  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port

  // `typ: 'access'`: `requireAuth` rejects tokens without a token-type claim.
  const token = jwt.sign({ id: 'user-1', deviceId: DEVICE_ID, typ: 'access' }, env.jwtSecret, { expiresIn: '1h' })
  const upload = (body: unknown) => fetch(`http://127.0.0.1:${port}/api/keys/upload-otpk`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  })

  try {
    const first = await upload(pageBody(1, 3))
    assert.equal(first.status, 201)
    assert.equal(stored.length, 1)
    assert.deepEqual(stored[0], { deviceId: DEVICE_ID, startKeyId: 1, endKeyId: 3 })

    const retry = await upload(pageBody(1, 3))
    assert.equal(retry.status, 200)
    assert.equal(stored.length, 1, 'a retry must not create a second page')

    // Race: both requests pass the overlap check before either insert lands.
    page.findFirst = async () => null
    const [a, b] = await Promise.all([upload(pageBody(11, 2)), upload(pageBody(11, 2))])
    assert.deepEqual([a.status, b.status].sort(), [200, 201], 'the unique loser answers 200, not 500')
    assert.equal(stored.length, 2, 'a raced duplicate page must not be stored twice')
    page.findFirst = overlapFindFirst

    const gap = await upload({ keys: [pageBody(21, 1).keys[0], pageBody(23, 1).keys[0]] })
    assert.equal(gap.status, 400, 'non-consecutive ids are rejected')
    assert.equal(stored.length, 2, 'a rejected page stores nothing')
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
    page.findFirst = originals.findFirst
    page.create = originals.create
    user.findUnique = originals.userFindUnique
    redis.get = originals.redisGet
    redis.setEx = originals.redisSetEx
  }
})
