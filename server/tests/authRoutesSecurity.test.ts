// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import cookieParser from 'cookie-parser'

process.env.SKIP_RATE_LIMIT = '1'
process.env.NYX_AT_REST_PEPPER = 'p-auth-routes-security'

import { prisma } from '../src/lib/prisma.js'
import { redisClient } from '../src/lib/redis.js'
import { pubClient, clearLocalActiveDeviceCache } from '../src/network/redisBridge.js'
import { signAccessToken, signRefreshToken, verifyTypedToken } from '../src/utils/jwt.js'
import { evaluateTokenGate } from '../src/utils/authGate.js'
import { identityKey } from '../src/utils/redisIdentity.js'
import { hashPassword } from '../src/utils/password.js'
import { ML_DSA_65_PUBLIC_KEY_BYTES } from '@nyx/shared'

const { default: authRouter } = await import('../src/routes/auth.js')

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
  app.use(cookieParser())
  app.use('/api/auth', authRouter)
  app.use(
    (
      err: { status?: number; message?: string },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      res.status(err.status ?? 500).json({ error: err.message ?? 'LOGOUT_FAILED' })
    }
  )
  return app
}

test('/logout returns 500 and keeps cookies when revocation fails', async () => {
  const refreshToken = prisma.refreshToken as unknown as Record<string, unknown>
  const original = refreshToken.findUnique
  refreshToken.findUnique = async () => {
    throw new Error('database unavailable')
  }

  const app = buildApp()
  const { port, close } = await listen(app)
  try {
    const refresh = signRefreshToken({ sub: 'user-logout', jti: 'r1', deviceId: 'dev-1' })
    const res = await fetch(`http://127.0.0.1:${port}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: `rt=${refresh}` }
    })
    assert.notEqual(res.status, 200, 'a failed revocation must not report logout success')
    const setCookie = res.headers.get('set-cookie') ?? ''
    assert.equal(/^(at|rt)=;/.test(setCookie), false, 'cookies stay so the client can retry')
  } finally {
    refreshToken.findUnique = original
    await close()
  }
})

test('/logout-all watermark rejects an access token issued before logout', async () => {
  const originalGet = redisClient.get
  const originalSetEx = redisClient.setEx
  const originalDel = redisClient.del
  const originalPublish = redisClient.publish
  const originalPubPublish = pubClient.publish
  const user = prisma.user as unknown as Record<string, unknown>
  const device = prisma.device as unknown as Record<string, unknown>
  const refreshToken = prisma.refreshToken as unknown as Record<string, unknown>
  const hidden = prisma.userHiddenConversation as unknown as Record<string, unknown>
  const originals = {
    userFindUnique: user.findUnique,
    deviceFindMany: device.findMany,
    refreshFindMany: refreshToken.findMany,
    refreshUpdateMany: refreshToken.updateMany,
    hiddenUpdateMany: hidden.updateMany,
    hiddenFindMany: hidden.findMany
  }
  const store = new Map<string, string>()
  const userId = 'user-logout-all'
  store.set(identityKey('active_device', userId), 'd1')

  redisClient.get = async (key: string) => store.get(key) ?? null
  redisClient.setEx = async (key: string, _seconds: number, value: string) => {
    store.set(key, value)
    return 'OK'
  }
  redisClient.del = async (key: string) => (store.delete(key) ? 1 : 0)
  redisClient.publish = async () => 1
  pubClient.publish = async () => 1
  user.findUnique = async () => ({ bannedAt: null, banReason: null })
  device.findMany = async () => [{ id: 'd1' }]
  refreshToken.findMany = async () => []
  refreshToken.updateMany = async () => ({ count: 1 })
  hidden.updateMany = async () => ({ count: 0 })
  hidden.findMany = async () => []
  clearLocalActiveDeviceCache()

  const app = buildApp()
  const { port, close } = await listen(app)
  try {
    const sameSecondIatMs = Math.floor(Date.now() / 1000) * 1000
    const access = signAccessToken({
      id: userId,
      role: 'USER',
      deviceId: 'd1',
      jti: 'aj-old',
      iatMs: sameSecondIatMs
    })
    const res = await fetch(`http://127.0.0.1:${port}/api/auth/logout-all`, {
      method: 'POST',
      headers: { cookie: `at=${access}` }
    })
    assert.equal(res.status, 200)
    assert.equal(store.get('revoked_jti:aj-old'), '1', 'the access JTI is blacklisted')

    const payload = verifyTypedToken(access, ['access'])
    assert.ok(payload, 'token payload decodes')
    const gate = await evaluateTokenGate(payload, {
      redis: {
        get: async (key) => store.get(key) ?? null,
        setEx: async (key, _seconds, value) => {
          store.set(key, value)
          return 'OK'
        }
      },
      db: { user: { findUnique: async () => ({ bannedAt: null, banReason: null }) } }
    })
    assert.equal(gate.ok, false, 'a same-second access token is rejected after logout-all')
    assert.equal(gate.ok === false && gate.status, 401)
  } finally {
    redisClient.get = originalGet
    redisClient.setEx = originalSetEx
    redisClient.del = originalDel
    redisClient.publish = originalPublish
    pubClient.publish = originalPubPublish
    user.findUnique = originals.userFindUnique
    device.findMany = originals.deviceFindMany
    refreshToken.findMany = originals.refreshFindMany
    refreshToken.updateMany = originals.refreshUpdateMany
    hidden.updateMany = originals.hiddenUpdateMany
    hidden.findMany = originals.hiddenFindMany
    clearLocalActiveDeviceCache()
    await close()
  }
})

test('password login with a missing fingerprint header returns 403 and no session', async () => {
  const user = prisma.user as unknown as Record<string, unknown>
  const originals = { userFindFirst: user.findFirst, userUpdate: user.update }
  const passwordHash = await hashPassword('password123')
  user.findFirst = async () => ({
    id: 'user-missing-fp',
    usernameHash: 'a'.repeat(10),
    shareId: null,
    encryptedProfile: null,
    isVerified: true,
    role: 'USER',
    bannedAt: null,
    banReason: null,
    passwordHash,
    devices: [
      {
        id: 'dev-1',
        fingerprint: 'stored-fingerprint',
        installationTag: null,
        encryptedPrivateKey: null
      }
    ]
  })
  user.update = async () => ({})

  const app = buildApp()
  const { port, close } = await listen(app)
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        usernameHash: 'a'.repeat(10),
        password: 'password123',
        deviceId: 'dev-1'
      })
    })
    const body = (await res.json()) as { error?: string; accessToken?: string }
    assert.equal(res.status, 403)
    assert.equal(body.error, 'IDENTITY_RECOVERY_REQUIRED')
    assert.equal(body.accessToken, undefined)
    assert.equal(res.headers.get('set-cookie'), null, 'no auth cookies are set')
  } finally {
    user.findFirst = originals.userFindFirst
    user.update = originals.userUpdate
    await close()
  }
})

test('password login with keys rejects a device binding mismatch', async () => {
  const user = prisma.user as unknown as Record<string, unknown>
  const device = prisma.device as unknown as Record<string, unknown>
  const originals = {
    userFindFirst: user.findFirst,
    deviceFindFirst: device.findFirst,
    deviceUpdate: device.update,
    deviceCreate: device.create
  }
  const passwordHash = await hashPassword('password123')
  const pq = Buffer.alloc(1216)
  const signing = Buffer.alloc(ML_DSA_65_PUBLIC_KEY_BYTES)
  const existing = {
    id: 'dev-1',
    fingerprint: 'stored-fingerprint',
    installationTag: null,
    pqPublicKey: pq,
    signingKeyV2: signing,
    encryptedPrivateKey: Buffer.from('old')
  }
  user.findFirst = async () => ({
    id: 'user-keys-mismatch',
    usernameHash: 'a'.repeat(10),
    shareId: null,
    encryptedProfile: null,
    isVerified: true,
    role: 'USER',
    bannedAt: null,
    banReason: null,
    passwordHash,
    devices: [existing]
  })
  device.findFirst = async () => existing
  device.update = async () => {
    throw new Error('device must not be updated')
  }
  device.create = async () => {
    throw new Error('device must not be created')
  }

  const app = buildApp()
  const { port, close } = await listen(app)
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        usernameHash: 'a'.repeat(10),
        password: 'password123',
        pqPublicKey: pq.toString('base64url'),
        signingKeyV2: signing.toString('base64url'),
        encryptedPrivateKey: 'attacker-key'
      })
    })
    const body = (await res.json()) as { error?: string; accessToken?: string }
    assert.equal(res.status, 403)
    assert.equal(body.error, 'IDENTITY_RECOVERY_REQUIRED')
    assert.equal(body.accessToken, undefined)
  } finally {
    user.findFirst = originals.userFindFirst
    device.findFirst = originals.deviceFindFirst
    device.update = originals.deviceUpdate
    device.create = originals.deviceCreate
    await close()
  }
})

test('password login with keys does not create a new device when the account has devices', async () => {
  const user = prisma.user as unknown as Record<string, unknown>
  const device = prisma.device as unknown as Record<string, unknown>
  const originals = {
    userFindFirst: user.findFirst,
    deviceFindFirst: device.findFirst,
    deviceCreate: device.create
  }
  const passwordHash = await hashPassword('password123')
  const pq = Buffer.alloc(1216)
  const signing = Buffer.alloc(ML_DSA_65_PUBLIC_KEY_BYTES)
  user.findFirst = async () => ({
    id: 'user-keys-new-device',
    usernameHash: 'a'.repeat(10),
    shareId: null,
    encryptedProfile: null,
    isVerified: true,
    role: 'USER',
    bannedAt: null,
    banReason: null,
    passwordHash,
    devices: [
      {
        id: 'dev-existing',
        fingerprint: 'stored-fingerprint',
        installationTag: null,
        pqPublicKey: Buffer.alloc(1216),
        signingKeyV2: Buffer.alloc(ML_DSA_65_PUBLIC_KEY_BYTES),
        encryptedPrivateKey: Buffer.from('old')
      }
    ]
  })
  device.findFirst = async () => null
  device.create = async () => {
    throw new Error('device must not be created')
  }

  const app = buildApp()
  const { port, close } = await listen(app)
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        usernameHash: 'a'.repeat(10),
        password: 'password123',
        pqPublicKey: pq.toString('base64url'),
        signingKeyV2: signing.toString('base64url'),
        encryptedPrivateKey: 'attacker-key'
      })
    })
    const body = (await res.json()) as { error?: string; accessToken?: string }
    assert.equal(res.status, 403)
    assert.equal(body.error, 'IDENTITY_RECOVERY_REQUIRED')
    assert.equal(body.accessToken, undefined)
  } finally {
    user.findFirst = originals.userFindFirst
    device.findFirst = originals.deviceFindFirst
    device.create = originals.deviceCreate
    await close()
  }
})

test('refresh updates lastActiveDay so the dead-man switch does not delete an active account', async () => {
  const user = prisma.user as unknown as Record<string, unknown>
  const refreshToken = prisma.refreshToken as unknown as Record<string, unknown>
  const originals = {
    userFindUnique: user.findUnique,
    userUpdateMany: user.updateMany,
    refreshFindUnique: refreshToken.findUnique,
    transaction: prisma.$transaction,
    redisGet: redisClient.get,
    redisSetEx: redisClient.setEx,
    redisPublish: redisClient.publish,
    pubPublish: pubClient.publish
  }
  const userId = 'user-refresh-active'
  const updateCalls: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }> = []
  user.findUnique = async () => ({ id: userId, role: 'USER', bannedAt: null })
  user.updateMany = async (args: {
    where: Record<string, unknown>
    data: Record<string, unknown>
  }) => {
    updateCalls.push(args)
    return { count: 1 }
  }
  refreshToken.findUnique = async () => ({
    id: 'row-1',
    jti: 'r1',
    familyId: 'fam-1',
    deviceId: 'd1',
    expiresAt: new Date(Date.now() + 60_000),
    revokedAt: null,
    replacedById: null
  })
  prisma.$transaction = (async (arg: unknown) => {
    const tx = {
      refreshToken: {
        updateMany: async () => ({ count: 1 }),
        create: async () => ({})
      }
    }
    if (typeof arg === 'function') return (arg as (t: unknown) => unknown)(tx)
    return Promise.all(arg as Promise<unknown>[])
  }) as typeof prisma.$transaction
  redisClient.get = async () => 'd1'
  redisClient.setEx = async () => 'OK'
  redisClient.publish = async () => 1
  pubClient.publish = async () => 1

  const app = buildApp()
  const { port, close } = await listen(app)
  try {
    const refresh = signRefreshToken({ sub: userId, jti: 'r1', deviceId: 'd1' })
    const res = await fetch(`http://127.0.0.1:${port}/api/auth/refresh`, {
      method: 'POST',
      headers: { cookie: `rt=${refresh}` }
    })
    assert.equal(res.status, 200)
    const activity = updateCalls.find((call) => call.where.id === userId)
    assert.ok(activity, 'refresh must update lastActiveDay')
    assert.ok(activity!.data.lastActiveDay instanceof Date)
  } finally {
    user.findUnique = originals.userFindUnique
    user.updateMany = originals.userUpdateMany
    refreshToken.findUnique = originals.refreshFindUnique
    prisma.$transaction = originals.transaction
    redisClient.get = originals.redisGet
    redisClient.setEx = originals.redisSetEx
    redisClient.publish = originals.redisPublish
    pubClient.publish = originals.pubPublish
    await close()
  }
})

test('/logout only deletes a push subscription after the session identifies the user', async () => {
  const push = prisma.pushSubscription as unknown as Record<string, unknown>
  const hidden = prisma.userHiddenConversation as unknown as Record<string, unknown>
  const originals = {
    pushDeleteMany: push.deleteMany,
    hiddenUpdateMany: hidden.updateMany,
    hiddenFindMany: hidden.findMany,
    redisSetEx: redisClient.setEx,
    redisDel: redisClient.del,
    redisPublish: redisClient.publish,
    pubPublish: pubClient.publish
  }
  const pushCalls: Array<{ where: Record<string, unknown> }> = []
  push.deleteMany = async (args: { where: Record<string, unknown> }) => {
    pushCalls.push(args)
    return { count: 1 }
  }
  hidden.updateMany = async () => ({ count: 0 })
  hidden.findMany = async () => []
  redisClient.setEx = async () => 'OK'
  redisClient.del = async () => 1
  redisClient.publish = async () => 1
  pubClient.publish = async () => 1

  const app = buildApp()
  const { port, close } = await listen(app)
  try {
    const anonymous = await fetch(`http://127.0.0.1:${port}/api/auth/logout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'https://push.example/victim' })
    })
    assert.equal(anonymous.status, 200)
    assert.equal(pushCalls.length, 0, 'an anonymous caller must not delete a push subscription')

    const access = signAccessToken({
      id: 'user-logout-push',
      role: 'USER',
      deviceId: 'd1',
      jti: 'aj-push'
    })
    const authed = await fetch(`http://127.0.0.1:${port}/api/auth/logout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `at=${access}` },
      body: JSON.stringify({ endpoint: 'https://push.example/own' })
    })
    assert.equal(authed.status, 200)
    assert.equal(pushCalls.length, 1)
    assert.deepEqual(pushCalls[0]?.where.device, { userId: 'user-logout-push' })
    assert.equal(typeof pushCalls[0]?.where.endpointSealed, 'string')
  } finally {
    push.deleteMany = originals.pushDeleteMany
    hidden.updateMany = originals.hiddenUpdateMany
    hidden.findMany = originals.hiddenFindMany
    redisClient.setEx = originals.redisSetEx
    redisClient.del = originals.redisDel
    redisClient.publish = originals.redisPublish
    pubClient.publish = originals.pubPublish
    await close()
  }
})

test('password login with a device fingerprint mismatch returns 403 and no session', async () => {
  const user = prisma.user as unknown as Record<string, unknown>
  const originals = { userFindFirst: user.findFirst, userUpdate: user.update }
  const passwordHash = await hashPassword('password123')
  user.findFirst = async () => ({
    id: 'user-mismatch',
    usernameHash: 'a'.repeat(10),
    shareId: null,
    encryptedProfile: null,
    isVerified: true,
    role: 'USER',
    bannedAt: null,
    banReason: null,
    passwordHash,
    devices: [
      {
        id: 'dev-1',
        fingerprint: 'stored-fingerprint',
        installationTag: null,
        encryptedPrivateKey: null
      }
    ]
  })
  user.update = async () => ({})

  const app = buildApp()
  const { port, close } = await listen(app)
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-nyx-fingerprint': 'different-fingerprint'
      },
      body: JSON.stringify({
        usernameHash: 'a'.repeat(10),
        password: 'password123',
        deviceId: 'dev-1'
      })
    })
    const body = (await res.json()) as { error?: string; accessToken?: string }
    assert.equal(res.status, 403)
    assert.equal(body.error, 'IDENTITY_RECOVERY_REQUIRED')
    assert.equal(body.accessToken, undefined)
    assert.equal(res.headers.get('set-cookie'), null, 'no auth cookies are set')
  } finally {
    user.findFirst = originals.userFindFirst
    user.update = originals.userUpdate
    await close()
  }
})
