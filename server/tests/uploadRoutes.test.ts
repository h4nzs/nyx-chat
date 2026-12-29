// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

process.env.SKIP_RATE_LIMIT = '1'
process.env.NYX_AT_REST_PEPPER = 'p-upload-routes'
process.env.JWT_SECRET = 'test-upload-routes-secret'
process.env.R2_ACCOUNT_ID = 'test-account'
process.env.R2_ACCESS_KEY_ID = 'AKIATEST'
process.env.R2_SECRET_ACCESS_KEY = 'test-secret'
process.env.R2_BUCKET_NAME = 'nyx-test'
process.env.R2_PUBLIC_DOMAIN = 'https://cdn.test'

const express = (await import('express')).default
const { prisma } = await import('../src/lib/prisma.js')
const { redisClient } = await import('../src/lib/redis.js')
const { env } = await import('../src/config.js')
const { s3Client, abortStaleMultipartUploads } = await import('../src/utils/r2.js')
const { signAccessToken } = await import('../src/utils/jwt.js')
const { objectKeyToken, signMultipartSession } = await import('../src/utils/uploadLimits.js')
const { encodeBurnerHost, burnerHostKey } = await import('../src/utils/burnerRooms.js')
const { default: uploadsRouter } = await import('../src/routes/uploads.js')

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const MB = 1024 * 1024

async function listen(app: express.Express): Promise<{
  port: number
  close: () => Promise<void>
}> {
  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      )
    }
  }
}

function buildApp(): express.Express {
  const app = express()
  app.use(express.json())
  app.use('/api/uploads', uploadsRouter)
  app.use(
    (
      err: { status?: number; message?: string },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      res.status(err.status ?? 500).json({ error: err.message ?? 'UPLOAD_ERROR' })
    }
  )
  return app
}

interface FakeState {
  objects: Map<string, Buffer>
  rows: Set<string>
  deletedKeys: string[]
  listParts: (key: string, uploadId: string) => Promise<unknown>
  complete: (key: string) => void
  abortError: Error | null
  uploads: Array<{ Key?: string; UploadId?: string; Initiated?: Date }>
  setBurnerHost: () => Promise<void>
  restore: () => void
}

function setupFake(initialObjects: Record<string, string | Buffer> = {}): FakeState {
  const state: FakeState = {
    objects: new Map(
      Object.entries(initialObjects).map(([key, value]) => [
        key,
        typeof value === 'string' ? Buffer.from(value) : value
      ])
    ),
    rows: new Set(),
    deletedKeys: [],
    listParts: async () => {
      throw Object.assign(new Error('NoSuchUpload'), {
        name: 'NoSuchUpload',
        $metadata: { httpStatusCode: 404 }
      })
    },
    complete: () => {},
    abortError: null,
    uploads: [],
    setBurnerHost: async () => {},
    restore: () => {}
  }

  const uploaded = prisma.uploadedObject as unknown as {
    updateMany: (args: unknown) => Promise<{ count: number }>
    deleteMany: (args: unknown) => Promise<{ count: number }>
    findFirst: (args: unknown) => Promise<{ objectKey: string } | null>
  }
  const originalUpdateMany = uploaded.updateMany
  const originalDeleteMany = uploaded.deleteMany
  const originalFindFirst = uploaded.findFirst
  const originalSend = s3Client.send
  const originalRedisGet = redisClient.get
  const originalRedisExists = redisClient.exists
  const originalRedisSendCommand = redisClient.sendCommand

  const keysFromWhere = (where: unknown): string[] => {
    const objectKey = (where as { objectKey?: unknown }).objectKey
    if (typeof objectKey === 'string') return [objectKey]
    const list = (objectKey as { in?: unknown[] } | undefined)?.in
    return Array.isArray(list) ? list.filter((key): key is string => typeof key === 'string') : []
  }

  uploaded.updateMany = async (args: unknown) => {
    const key = (args as { where: { objectKey?: string } }).where.objectKey
    return { count: key && state.rows.has(key) ? 1 : 0 }
  }
  uploaded.deleteMany = async (args: unknown) => {
    const keys = keysFromWhere((args as { where: unknown }).where)
    let count = 0
    for (const key of keys) if (state.rows.delete(key)) count += 1
    return { count }
  }
  uploaded.findFirst = async (args: unknown) => {
    const key = (args as { where: { objectKey: string } }).where.objectKey
    return state.rows.has(key) ? { objectKey: key } : null
  }

  s3Client.send = (async (command: unknown) => {
    const name = (command as { constructor: { name: string } }).constructor.name
    const input = (command as { input: Record<string, unknown> }).input ?? {}
    const key = typeof input.Key === 'string' ? input.Key : ''
    if (name === 'GetObjectCommand') {
      const bytes = state.objects.get(key)
      if (!bytes) {
        throw Object.assign(new Error('NoSuchKey'), {
          name: 'NoSuchKey',
          $metadata: { httpStatusCode: 404 }
        })
      }
      return {
        Body: (async function* () {
          yield bytes
        })(),
        ContentLength: bytes.length
      }
    }
    if (name === 'DeleteObjectsCommand') {
      const objects = (input.Delete as { Objects?: Array<{ Key?: string }> })?.Objects ?? []
      for (const object of objects) {
        if (!object.Key) continue
        state.deletedKeys.push(object.Key)
        state.objects.delete(object.Key)
      }
      return { Errors: [] }
    }
    if (name === 'DeleteObjectCommand') {
      state.deletedKeys.push(key)
      state.objects.delete(key)
      return {}
    }
    if (name === 'ListPartsCommand') {
      return state.listParts(key, String(input.UploadId ?? ''))
    }
    if (name === 'CompleteMultipartUploadCommand') {
      state.complete(key)
      return { Key: key }
    }
    if (name === 'AbortMultipartUploadCommand') {
      if (state.abortError) throw state.abortError
      return {}
    }
    if (name === 'ListMultipartUploadsCommand') {
      return { Uploads: state.uploads, IsTruncated: false }
    }
    throw new Error(`Unexpected S3 command: ${name}`)
  }) as typeof s3Client.send

  let burnerHost: string | null = null
  redisClient.get = async (redisKey: string) =>
    burnerHost && redisKey === burnerHostKey('burner_room') ? burnerHost : null
  redisClient.exists = async () => 0
  redisClient.sendCommand = (async () => 'mock-sha') as typeof redisClient.sendCommand

  state.setBurnerHost = async () => {
    burnerHost = await encodeBurnerHost({
      userId: 'host-user',
      deviceId: 'host-device',
      pqPk: 'host-pq-key'
    })
  }
  state.restore = () => {
    uploaded.updateMany = originalUpdateMany
    uploaded.deleteMany = originalDeleteMany
    uploaded.findFirst = originalFindFirst
    s3Client.send = originalSend
    redisClient.get = originalRedisGet
    redisClient.exists = originalRedisExists
    redisClient.sendCommand = originalRedisSendCommand
    burnerHost = null
  }
  return state
}

function authHeaders(userId = 'user-1'): Record<string, string> {
  return {
    authorization: `Bearer ${signAccessToken({ id: userId })}`,
    'content-type': 'application/json'
  }
}

async function postJson(
  port: number,
  path: string,
  body: unknown,
  headers: Record<string, string>
): Promise<Response> {
  return await fetch(`http://127.0.0.1:${port}/api/uploads${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body)
  })
}

test('/confirm deletes a mismatched object and its ledger row', async (t) => {
  const key = 'attachments/11111111-1111-4111-8111-111111111111'
  const fake = setupFake({ [key]: 'stored-bytes' })
  fake.rows.add(key)
  t.after(() => fake.restore())
  const app = buildApp()
  const { port, close } = await listen(app)
  try {
    const res = await postJson(
      port,
      '/confirm',
      {
        key,
        keyToken: objectKeyToken('user-1', key, env.jwtSecret),
        checksum: sha256('different-bytes')
      },
      authHeaders()
    )
    assert.equal(res.status, 422)
    assert.deepEqual(await res.json(), { error: 'UPLOAD_CHECKSUM_MISMATCH' })
    assert.ok(fake.deletedKeys.includes(key), 'mismatched object is deleted from R2')
    assert.equal(fake.rows.has(key), false, 'ledger row is removed with the object')
  } finally {
    await close()
  }
})

test('/confirm deletes the object when its ledger row is missing', async (t) => {
  const key = 'attachments/22222222-2222-4222-8222-222222222222'
  const fake = setupFake({ [key]: 'verified-bytes' })
  t.after(() => fake.restore())
  const app = buildApp()
  const { port, close } = await listen(app)
  try {
    const res = await postJson(
      port,
      '/confirm',
      {
        key,
        keyToken: objectKeyToken('user-1', key, env.jwtSecret),
        checksum: sha256('verified-bytes')
      },
      authHeaders()
    )
    assert.equal(res.status, 404)
    assert.deepEqual(await res.json(), { error: 'UPLOAD_NOT_FOUND' })
    assert.ok(fake.deletedKeys.includes(key), 'orphan object is deleted before 404')
  } finally {
    await close()
  }
})

test('/confirm updates deleteAt for a verified object', async (t) => {
  const key = 'attachments/33333333-3333-4333-8333-333333333333'
  const fake = setupFake({ [key]: 'verified-bytes' })
  fake.rows.add(key)
  t.after(() => fake.restore())
  const app = buildApp()
  const { port, close } = await listen(app)
  try {
    const res = await postJson(
      port,
      '/confirm',
      {
        key,
        keyToken: objectKeyToken('user-1', key, env.jwtSecret),
        checksum: sha256('verified-bytes'),
        fileRetention: 60
      },
      authHeaders()
    )
    assert.equal(res.status, 200)
    const body = (await res.json()) as { ok: boolean; key: string; deleteAt: string }
    assert.equal(body.ok, true)
    assert.equal(body.key, key)
    assert.ok(body.deleteAt)
  } finally {
    await close()
  }
})

test('/delete rejects a bad key token and deletes a valid one', async (t) => {
  const key = 'attachments/44444444-4444-4444-8444-444444444444'
  const fake = setupFake({ [key]: 'cipher' })
  fake.rows.add(key)
  t.after(() => fake.restore())
  const app = buildApp()
  const { port, close } = await listen(app)
  try {
    const bad = await postJson(port, '/delete', { key, keyToken: 'bad-token' }, authHeaders())
    assert.equal(bad.status, 403)
    assert.equal(fake.deletedKeys.length, 0)

    const good = await postJson(
      port,
      '/delete',
      { key, keyToken: objectKeyToken('user-1', key, env.jwtSecret) },
      authHeaders()
    )
    assert.equal(good.status, 200)
    assert.ok(fake.deletedKeys.includes(key))
    assert.equal(fake.rows.has(key), false)
  } finally {
    await close()
  }
})

test('/multipart/complete verifies parts, completes, and updates the ledger', async (t) => {
  const key = 'attachments/55555555-5555-4555-8555-555555555555'
  const payload = Buffer.from('0123456789abcdef')
  const checksum = sha256(payload)
  const fake = setupFake()
  fake.rows.add(key)
  fake.listParts = async () => ({
    Parts: [
      { PartNumber: 1, Size: 8, ETag: '"etag-1"' },
      { PartNumber: 2, Size: 8, ETag: '"etag-2"' }
    ]
  })
  fake.complete = () => fake.objects.set(key, payload)
  t.after(() => fake.restore())
  const session = signMultipartSession(
    {
      ownerId: 'user-1',
      key,
      uploadId: 'upload-1',
      fileSize: 16,
      partSize: 8,
      checksum,
      fileRetention: 0,
      folder: 'attachments'
    },
    env.jwtSecret
  )
  const app = buildApp()
  const { port, close } = await listen(app)
  try {
    const res = await postJson(port, '/multipart/complete', { token: session }, authHeaders())
    assert.equal(res.status, 200)
    const body = (await res.json()) as { ok: boolean; key: string }
    assert.equal(body.ok, true)
    assert.equal(body.key, key)
  } finally {
    await close()
  }
})

test('/multipart/complete deletes an object when its ledger row is missing', async (t) => {
  const key = 'attachments/66666666-6666-4666-8666-666666666666'
  const payload = Buffer.from('0123456789abcdef')
  const checksum = sha256(payload)
  const fake = setupFake()
  fake.listParts = async () => ({
    Parts: [
      { PartNumber: 1, Size: 8, ETag: '"etag-1"' },
      { PartNumber: 2, Size: 8, ETag: '"etag-2"' }
    ]
  })
  fake.complete = () => fake.objects.set(key, payload)
  t.after(() => fake.restore())
  const session = signMultipartSession(
    {
      ownerId: 'user-1',
      key,
      uploadId: 'upload-1',
      fileSize: 16,
      partSize: 8,
      checksum,
      fileRetention: 0,
      folder: 'attachments'
    },
    env.jwtSecret
  )
  const app = buildApp()
  const { port, close } = await listen(app)
  try {
    const res = await postJson(port, '/multipart/complete', { token: session }, authHeaders())
    assert.equal(res.status, 404)
    assert.deepEqual(await res.json(), { error: 'UPLOAD_NOT_FOUND' })
    assert.ok(fake.deletedKeys.includes(key), 'orphan object is deleted before 404')
  } finally {
    await close()
  }
})

test('/multipart/complete recovers a lost Complete response for a stored object', async (t) => {
  const key = 'attachments/77777777-7777-4777-8777-777777777777'
  const payload = Buffer.from('0123456789abcdef')
  const checksum = sha256(payload)
  const fake = setupFake({ [key]: payload })
  fake.rows.add(key)
  t.after(() => fake.restore())
  const session = signMultipartSession(
    {
      ownerId: 'user-1',
      key,
      uploadId: 'upload-1',
      fileSize: 16,
      partSize: 8,
      checksum,
      fileRetention: 0,
      folder: 'attachments'
    },
    env.jwtSecret
  )
  const app = buildApp()
  const { port, close } = await listen(app)
  try {
    const res = await postJson(port, '/multipart/complete', { token: session }, authHeaders())
    assert.equal(res.status, 200)
    const body = (await res.json()) as { ok: boolean; key: string }
    assert.equal(body.ok, true)
    assert.equal(body.key, key)
  } finally {
    await close()
  }
})

test('/burner-confirm deletes an object whose ledger row is missing', async (t) => {
  const key = 'burner/88888888-8888-4888-8888-888888888888'
  const fake = setupFake({ [key]: 'verified-bytes' })
  await fake.setBurnerHost()
  t.after(() => fake.restore())
  const app = buildApp()
  const { port, close } = await listen(app)
  try {
    const res = await postJson(
      port,
      '/burner-confirm',
      {
        key,
        keyToken: objectKeyToken('burner:burner_room', key, env.jwtSecret),
        checksum: sha256('verified-bytes'),
        roomId: 'burner_room'
      },
      { 'content-type': 'application/json' }
    )
    assert.equal(res.status, 404)
    assert.deepEqual(await res.json(), { error: 'UPLOAD_NOT_FOUND' })
    assert.ok(fake.deletedKeys.includes(key), 'orphan burner object is deleted before 404')
  } finally {
    await close()
  }
})

test('abortStaleMultipartUploads rejects when an abort fails', async (t) => {
  const fake = setupFake()
  fake.uploads = [{ Key: 'attachments/stale', UploadId: 'old-upload', Initiated: new Date(0) }]
  fake.abortError = new Error('R2 abort failed')
  t.after(() => fake.restore())

  await assert.rejects(
    abortStaleMultipartUploads(new Date(Date.now() + 60_000)),
    /Failed to abort 1 stale multipart upload/
  )
})

test('expected multipart part size matches the server helper for one part', async (t) => {
  const key = 'attachments/99999999-9999-4999-8999-999999999999'
  const payload = Buffer.from('0123456789abcdef')
  const fake = setupFake({ [key]: payload })
  fake.rows.add(key)
  fake.listParts = async () => ({ Parts: [{ PartNumber: 1, Size: 16, ETag: '"etag"' }] })
  t.after(() => fake.restore())
  const session = signMultipartSession(
    {
      ownerId: 'user-1',
      key,
      uploadId: 'upload-single-part',
      fileSize: 16,
      partSize: MB,
      checksum: sha256(payload),
      fileRetention: 0,
      folder: 'attachments'
    },
    env.jwtSecret
  )
  const app = buildApp()
  const { port, close } = await listen(app)
  try {
    const res = await postJson(port, '/multipart/complete', { token: session }, authHeaders())
    assert.equal(res.status, 200)
  } finally {
    await close()
  }
})
