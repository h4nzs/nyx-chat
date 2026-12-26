// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import cookieParser from 'cookie-parser'

process.env.SKIP_RATE_LIMIT = '1'
process.env.NYX_AT_REST_PEPPER = 'p-account-deletion'

import { prisma } from '../src/lib/prisma.js'
import { redisClient } from '../src/lib/redis.js'
import { pubClient, clearLocalActiveDeviceCache } from '../src/network/redisBridge.js'
import { identityKey } from '../src/utils/redisIdentity.js'
import { signAccessToken } from '../src/utils/jwt.js'
import { hashPassword } from '../src/utils/password.js'
import {
  deleteUserWithTombstone,
  revokeDeletedAccountAccess,
  type AccountRevokeRedis,
  type UserDeletionDb
} from '../src/utils/accountDeletion.js'

const { default: usersRouter } = await import('../src/routes/users.js')

function buildApp(): express.Express {
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/users', usersRouter)
  app.use(
    (
      err: { status?: number; message?: string },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      res.status(err.status ?? 500).json({ error: err.message ?? 'ERROR' })
    }
  )
  return app
}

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

test('deleteUserWithTombstone locks the username, writes the tombstone, then deletes the user', async () => {
  const order: string[] = []
  let tombstone: Record<string, unknown> | undefined
  const now = new Date('2026-12-18T00:00:00Z')
  let deletedWhere: unknown
  const db = {
    async $transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      return fn({
        $queryRaw: async () => {
          order.push('lock')
          return 1
        },
        deletedAccount: {
          upsert: async (args: {
            where: { usernameHash: string }
            create: { usernameHash: string; expiresAt: Date }
            update: { deletedAt: Date; expiresAt: Date }
          }) => {
            order.push('tombstone')
            tombstone = args
            return {}
          }
        },
        user: {
          deleteMany: async (args: { where: { id: string } }) => {
            order.push('delete')
            deletedWhere = args.where
            return { count: 1 }
          }
        }
      } as never)
    }
  } as unknown as UserDeletionDb

  await deleteUserWithTombstone(db, {
    userId: 'user-1',
    usernameHash: 'hash-1',
    retentionDays: 14,
    now
  })

  assert.deepEqual(order, ['lock', 'tombstone', 'delete'])
  assert.deepEqual(deletedWhere, { id: 'user-1' })
  assert.deepEqual(tombstone!.create, {
    usernameHash: 'hash-1',
    expiresAt: new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000)
  })
})

test('revokeDeletedAccountAccess sets the watermark, clears active device, and bumps conversation epochs', async () => {
  const store = new Map<string, string>()
  store.set(identityKey('active_device', 'user-1'), 'd1')
  const published: string[] = []
  let bumpArgs: unknown
  const redis: AccountRevokeRedis = {
    async setEx(key, _seconds, value) {
      store.set(key, value)
      return 'OK'
    },
    async del(key) {
      store.delete(key)
      return 1
    },
    async publish(channel) {
      published.push(channel)
      return 1
    }
  }
  const db = {
    userHiddenConversation: {
      async updateMany(args: { data?: { tokenEpoch?: unknown } }) {
        if (args.data?.tokenEpoch) bumpArgs = args
        return { count: 1 }
      }
    }
  }

  await revokeDeletedAccountAccess(redis, db, 'user-1')

  assert.equal(store.has(identityKey('tokens_revoked_after', 'user-1')), true)
  assert.equal(store.has(identityKey('active_device', 'user-1')), false)
  assert.equal(published.length, 1, 'active device cache invalidation is published')
  assert.equal(
    (bumpArgs as { data: { tokenEpoch: { increment: number } } }).data.tokenEpoch.increment,
    1
  )
})

test('DELETE /me deletes the account, writes the tombstone, and revokes access', async () => {
  const user = prisma.user as unknown as Record<string, unknown>
  const uploadedObject = prisma.uploadedObject as unknown as Record<string, unknown>
  const hidden = prisma.userHiddenConversation as unknown as Record<string, unknown>
  const story = prisma.story as unknown as Record<string, unknown>
  const blocked = prisma.blockedUser as unknown as Record<string, unknown>
  const report = prisma.report as unknown as Record<string, unknown>
  const request = prisma.messageRequest as unknown as Record<string, unknown>
  const originals = {
    userFindUnique: user.findUnique,
    userUpdateMany: user.updateMany,
    uploadedFindMany: uploadedObject.findMany,
    hiddenDeleteMany: hidden.deleteMany,
    hiddenUpdateMany: hidden.updateMany,
    hiddenFindMany: hidden.findMany,
    storyDeleteMany: story.deleteMany,
    blockedDeleteMany: blocked.deleteMany,
    reportDeleteMany: report.deleteMany,
    requestDeleteMany: request.deleteMany,
    transaction: prisma.$transaction,
    redisGet: redisClient.get,
    redisSetEx: redisClient.setEx,
    redisDel: redisClient.del,
    redisPublish: redisClient.publish,
    pubPublish: pubClient.publish
  }
  const passwordHash = await hashPassword('password123')
  const store = new Map<string, string>([
    [identityKey('active_device', 'user-1'), 'd2'],
    ['ban_status:user-1', 'OK']
  ])
  const setExKeys: string[] = []
  const delKeys: string[] = []
  const tombstones: Array<{ usernameHash: string; expiresAt: Date }> = []
  const deletedIds: string[] = []
  user.findUnique = async () => ({
    id: 'user-1',
    usernameHash: 'hash-user-1',
    passwordHash,
    bannedAt: null,
    banReason: null
  })
  user.updateMany = async () => ({ count: 1 })
  uploadedObject.findMany = async () => []
  hidden.deleteMany = async () => ({ count: 0 })
  hidden.updateMany = async () => ({ count: 0 })
  hidden.findMany = async () => []
  story.deleteMany = async () => ({ count: 0 })
  blocked.deleteMany = async () => ({ count: 0 })
  report.deleteMany = async () => ({ count: 0 })
  request.deleteMany = async () => ({ count: 0 })
  prisma.$transaction = (async (arg: unknown) => {
    const tx = {
      $queryRaw: async () => 1,
      deletedAccount: {
        upsert: async (args: { create: { usernameHash: string; expiresAt: Date } }) => {
          tombstones.push(args.create)
          return {}
        }
      },
      user: {
        deleteMany: async (args: { where: { id: string } }) => {
          deletedIds.push(args.where.id)
          return { count: 1 }
        }
      }
    }
    if (typeof arg === 'function') return (arg as (t: unknown) => unknown)(tx)
    return Promise.all(arg as Promise<unknown>[])
  }) as typeof prisma.$transaction
  redisClient.get = async (key: string) => store.get(key) ?? null
  redisClient.setEx = async (key: string) => {
    setExKeys.push(key)
    return 'OK'
  }
  redisClient.del = async (key: string) => {
    delKeys.push(key)
    return 1
  }
  redisClient.publish = async () => 1
  pubClient.publish = async () => 1
  clearLocalActiveDeviceCache()

  const app = buildApp()
  const { port, close } = await listen(app)
  try {
    const access = signAccessToken({
      id: 'user-1',
      role: 'USER',
      deviceId: 'd2',
      jti: 'access-delete'
    })
    const res = await fetch(`http://127.0.0.1:${port}/api/users/me`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', cookie: `at=${access}` },
      body: JSON.stringify({ password: 'password123' })
    })
    assert.equal(res.status, 204)
    assert.deepEqual(deletedIds, ['user-1'])
    assert.equal(tombstones.length, 1)
    assert.equal(tombstones[0]!.usernameHash, 'hash-user-1')
    assert.equal(setExKeys.includes(identityKey('tokens_revoked_after', 'user-1')), true)
    assert.equal(delKeys.includes(identityKey('active_device', 'user-1')), true)
  } finally {
    user.findUnique = originals.userFindUnique
    user.updateMany = originals.userUpdateMany
    uploadedObject.findMany = originals.uploadedFindMany
    hidden.deleteMany = originals.hiddenDeleteMany
    hidden.updateMany = originals.hiddenUpdateMany
    hidden.findMany = originals.hiddenFindMany
    story.deleteMany = originals.storyDeleteMany
    blocked.deleteMany = originals.blockedDeleteMany
    report.deleteMany = originals.reportDeleteMany
    request.deleteMany = originals.requestDeleteMany
    prisma.$transaction = originals.transaction
    redisClient.get = originals.redisGet
    redisClient.setEx = originals.redisSetEx
    redisClient.del = originals.redisDel
    redisClient.publish = originals.redisPublish
    pubClient.publish = originals.pubPublish
    clearLocalActiveDeviceCache()
    await close()
  }
})

test('DELETE /me keeps the deletion marker on failure and allows a retry', async () => {
  const user = prisma.user as unknown as Record<string, unknown>
  const uploadedObject = prisma.uploadedObject as unknown as Record<string, unknown>
  const hidden = prisma.userHiddenConversation as unknown as Record<string, unknown>
  const story = prisma.story as unknown as Record<string, unknown>
  const blocked = prisma.blockedUser as unknown as Record<string, unknown>
  const report = prisma.report as unknown as Record<string, unknown>
  const request = prisma.messageRequest as unknown as Record<string, unknown>
  const originals = {
    userFindUnique: user.findUnique,
    userUpdateMany: user.updateMany,
    uploadedFindMany: uploadedObject.findMany,
    hiddenDeleteMany: hidden.deleteMany,
    hiddenUpdateMany: hidden.updateMany,
    hiddenFindMany: hidden.findMany,
    storyDeleteMany: story.deleteMany,
    blockedDeleteMany: blocked.deleteMany,
    reportDeleteMany: report.deleteMany,
    requestDeleteMany: request.deleteMany,
    transaction: prisma.$transaction,
    redisGet: redisClient.get,
    redisSetEx: redisClient.setEx,
    redisDel: redisClient.del,
    redisPublish: redisClient.publish,
    pubPublish: pubClient.publish
  }
  const passwordHash = await hashPassword('password123')
  const store = new Map<string, string>([
    [identityKey('active_device', 'user-retry'), 'd2'],
    ['ban_status:user-retry', 'OK']
  ])
  const markerCalls: Array<Record<string, unknown>> = []
  const deletedIds: string[] = []
  let failStorage = true
  user.findUnique = async () => ({
    id: 'user-retry',
    usernameHash: 'hash-user-retry',
    passwordHash,
    bannedAt: null,
    banReason: null
  })
  user.updateMany = async (args: { data?: Record<string, unknown> }) => {
    markerCalls.push(args.data ?? {})
    return { count: 1 }
  }
  uploadedObject.findMany = async () => {
    if (failStorage) throw new Error('R2 ledger read failed')
    return []
  }
  hidden.deleteMany = async () => ({ count: 0 })
  hidden.updateMany = async () => ({ count: 0 })
  hidden.findMany = async () => []
  story.deleteMany = async () => ({ count: 0 })
  blocked.deleteMany = async () => ({ count: 0 })
  report.deleteMany = async () => ({ count: 0 })
  request.deleteMany = async () => ({ count: 0 })
  prisma.$transaction = (async (arg: unknown) => {
    const tx = {
      $queryRaw: async () => 1,
      deletedAccount: { upsert: async () => ({}) },
      user: {
        deleteMany: async (args: { where: { id: string } }) => {
          deletedIds.push(args.where.id)
          return { count: 1 }
        }
      }
    }
    if (typeof arg === 'function') return (arg as (t: unknown) => unknown)(tx)
    return Promise.all(arg as Promise<unknown>[])
  }) as typeof prisma.$transaction
  redisClient.get = async (key: string) => store.get(key) ?? null
  redisClient.setEx = async () => 'OK'
  redisClient.del = async () => 1
  redisClient.publish = async () => 1
  pubClient.publish = async () => 1
  clearLocalActiveDeviceCache()

  const app = buildApp()
  const { port, close } = await listen(app)
  try {
    const access = signAccessToken({
      id: 'user-retry',
      role: 'USER',
      deviceId: 'd2',
      jti: 'access-retry'
    })
    const first = await fetch(`http://127.0.0.1:${port}/api/users/me`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', cookie: `at=${access}` },
      body: JSON.stringify({ password: 'password123' })
    })
    assert.equal(first.status, 503)
    assert.equal(
      markerCalls.some((data) => data.deletionStartedAt === null),
      false,
      'a failed purge must keep deletionStartedAt so the deletion stays resumable'
    )
    assert.ok(markerCalls[0]?.deletionStartedAt instanceof Date)
    assert.deepEqual(deletedIds, [])

    failStorage = false
    const retry = await fetch(`http://127.0.0.1:${port}/api/users/me`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', cookie: `at=${access}` },
      body: JSON.stringify({ password: 'password123' })
    })
    assert.equal(retry.status, 204)
    assert.deepEqual(deletedIds, ['user-retry'])
  } finally {
    user.findUnique = originals.userFindUnique
    user.updateMany = originals.userUpdateMany
    uploadedObject.findMany = originals.uploadedFindMany
    hidden.deleteMany = originals.hiddenDeleteMany
    hidden.updateMany = originals.hiddenUpdateMany
    hidden.findMany = originals.hiddenFindMany
    story.deleteMany = originals.storyDeleteMany
    blocked.deleteMany = originals.blockedDeleteMany
    report.deleteMany = originals.reportDeleteMany
    request.deleteMany = originals.requestDeleteMany
    prisma.$transaction = originals.transaction
    redisClient.get = originals.redisGet
    redisClient.setEx = originals.redisSetEx
    redisClient.del = originals.redisDel
    redisClient.publish = originals.redisPublish
    pubClient.publish = originals.pubPublish
    clearLocalActiveDeviceCache()
    await close()
  }
})

test('DELETE /me/devices keeps the current session when a historical device is removed', async () => {
  const device = prisma.device as unknown as Record<string, unknown>
  const refreshToken = prisma.refreshToken as unknown as Record<string, unknown>
  const user = prisma.user as unknown as Record<string, unknown>
  const hidden = prisma.userHiddenConversation as unknown as Record<string, unknown>
  const originals = {
    deviceDeleteMany: device.deleteMany,
    refreshDeleteMany: refreshToken.deleteMany,
    userFindUnique: user.findUnique,
    hiddenUpdateMany: hidden.updateMany,
    redisGet: redisClient.get,
    redisSetEx: redisClient.setEx,
    redisDel: redisClient.del,
    redisPublish: redisClient.publish,
    pubPublish: pubClient.publish
  }
  const setExKeys: string[] = []
  const delKeys: string[] = []
  const downstream: string[] = []
  const store = new Map<string, string>([
    [identityKey('active_device', 'user-1'), 'd2'],
    ['ban_status:user-1', 'OK']
  ])
  device.deleteMany = async () => ({ count: 1 })
  refreshToken.deleteMany = async () => ({ count: 1 })
  user.findUnique = async () => ({ bannedAt: null, banReason: null })
  hidden.updateMany = async () => ({ count: 0 })
  redisClient.get = async (key: string) => store.get(key) ?? null
  redisClient.setEx = async (key: string) => {
    setExKeys.push(key)
    return 'OK'
  }
  redisClient.del = async (key: string) => {
    delKeys.push(key)
    return 1
  }
  redisClient.publish = async () => 1
  pubClient.publish = async (channel: string) => {
    if (channel === 'nyx:downstream') downstream.push(channel)
    return 1
  }
  clearLocalActiveDeviceCache()

  const app = buildApp()
  const { port, close } = await listen(app)
  try {
    const access = signAccessToken({
      id: 'user-1',
      role: 'USER',
      deviceId: 'd2',
      jti: 'access-1'
    })
    const res = await fetch(`http://127.0.0.1:${port}/api/users/me/devices/d1`, {
      method: 'DELETE',
      headers: { cookie: `at=${access}` }
    })
    assert.equal(res.status, 200)
    assert.equal(
      setExKeys.some((key) => key === identityKey('tokens_revoked_after', 'user-1')),
      false,
      'historical device deletion must not revoke the current token'
    )
    assert.equal(
      delKeys.includes(identityKey('active_device', 'user-1')),
      false,
      'historical device deletion must not clear active_device'
    )
    assert.equal(downstream.length, 0, 'historical device deletion sends no session KICK')
  } finally {
    device.deleteMany = originals.deviceDeleteMany
    refreshToken.deleteMany = originals.refreshDeleteMany
    user.findUnique = originals.userFindUnique
    hidden.updateMany = originals.hiddenUpdateMany
    redisClient.get = originals.redisGet
    redisClient.setEx = originals.redisSetEx
    redisClient.del = originals.redisDel
    redisClient.publish = originals.redisPublish
    pubClient.publish = originals.pubPublish
    clearLocalActiveDeviceCache()
    await close()
  }
})

test('DELETE /me/devices revokes the session when the current device is removed', async () => {
  const device = prisma.device as unknown as Record<string, unknown>
  const refreshToken = prisma.refreshToken as unknown as Record<string, unknown>
  const user = prisma.user as unknown as Record<string, unknown>
  const hidden = prisma.userHiddenConversation as unknown as Record<string, unknown>
  const originals = {
    deviceDeleteMany: device.deleteMany,
    refreshDeleteMany: refreshToken.deleteMany,
    userFindUnique: user.findUnique,
    hiddenUpdateMany: hidden.updateMany,
    hiddenFindMany: hidden.findMany,
    redisGet: redisClient.get,
    redisSetEx: redisClient.setEx,
    redisDel: redisClient.del,
    redisPublish: redisClient.publish,
    pubPublish: pubClient.publish
  }
  const setExKeys: string[] = []
  const delKeys: string[] = []
  const downstream: string[] = []
  const store = new Map<string, string>([
    [identityKey('active_device', 'user-1'), 'd2'],
    ['ban_status:user-1', 'OK']
  ])
  device.deleteMany = async () => ({ count: 1 })
  refreshToken.deleteMany = async () => ({ count: 1 })
  user.findUnique = async () => ({ bannedAt: null, banReason: null })
  hidden.updateMany = async () => ({ count: 0 })
  hidden.findMany = async () => []
  redisClient.get = async (key: string) => store.get(key) ?? null
  redisClient.setEx = async (key: string) => {
    setExKeys.push(key)
    return 'OK'
  }
  redisClient.del = async (key: string) => {
    delKeys.push(key)
    return 1
  }
  redisClient.publish = async () => 1
  pubClient.publish = async (channel: string) => {
    if (channel === 'nyx:downstream') downstream.push(channel)
    return 1
  }
  clearLocalActiveDeviceCache()

  const app = buildApp()
  const { port, close } = await listen(app)
  try {
    const access = signAccessToken({
      id: 'user-1',
      role: 'USER',
      deviceId: 'd2',
      jti: 'access-2'
    })
    const res = await fetch(`http://127.0.0.1:${port}/api/users/me/devices/d2`, {
      method: 'DELETE',
      headers: { cookie: `at=${access}` }
    })
    assert.equal(res.status, 200)
    assert.equal(
      setExKeys.includes(identityKey('tokens_revoked_after', 'user-1')),
      true,
      'current device deletion must set the token revocation watermark'
    )
    assert.equal(
      delKeys.includes(identityKey('active_device', 'user-1')),
      true,
      'current device deletion must clear active_device'
    )
    assert.equal(downstream.length, 1, 'current device deletion sends a session KICK')
  } finally {
    device.deleteMany = originals.deviceDeleteMany
    refreshToken.deleteMany = originals.refreshDeleteMany
    user.findUnique = originals.userFindUnique
    hidden.updateMany = originals.hiddenUpdateMany
    hidden.findMany = originals.hiddenFindMany
    redisClient.get = originals.redisGet
    redisClient.setEx = originals.redisSetEx
    redisClient.del = originals.redisDel
    redisClient.publish = originals.redisPublish
    pubClient.publish = originals.pubPublish
    clearLocalActiveDeviceCache()
    await close()
  }
})
