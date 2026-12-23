// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { handleKeySync, type RealtimeContext } from '../src/network/realtimeHandlers.js'
import { routingCandidates } from '../src/utils/routingIdentity.js'

interface SentCall {
  target: string
  opCode: number
  data: unknown
}

function makeCtx(prisma: Record<string, unknown>, redis?: RealtimeContext['redisClient']) {
  const sent: SentCall[] = []
  const ctx = {
    sendToUser: async () => {},
    sendToDevice: async () => {},
    broadcastToUsers: async () => {},
    sendJsonToUser: async (target: string, opCode: number, data: unknown) => {
      sent.push({ target, opCode, data })
    },
    checkRateLimit: async () => true,
    isActiveDeviceAllowed: async () => true,
    prisma: prisma as unknown as RealtimeContext['prisma'],
    redisClient: redis ?? ({} as RealtimeContext['redisClient']),
    pubClient: {} as RealtimeContext['pubClient']
  } as unknown as RealtimeContext
  return { ctx, sent }
}

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')

function makeGroupWriteCtx(opts: {
  member: boolean
  adminToken?: string
  isGroup?: boolean
  requesterIds?: string[]
}) {
  let creates = 0
  const adminSecretHash = opts.adminToken ? sha256(opts.adminToken) : null
  const prisma: Record<string, unknown> = {
    conversation: {
      findUnique: async () => ({
        id: 'c1',
        groupState: (opts.isGroup ?? true) ? { adminSecretHash, groupEpoch: 0 } : null
      }),
      update: async () => ({ messageSeq: 1 })
    },
    message: {
      create: async () => {
        creates += 1
        return { id: 'sys-1' }
      }
    },
    userHiddenConversation: {
      findFirst: async () =>
        opts.member
          ? { id: 'row', tokenEpoch: 0, expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) }
          : null,
      findMany: async (args: { where?: { userId?: { in?: string[] } } }) => {
        const candidates = args.where?.userId?.in ?? []
        if (opts.member) return candidates.map((userId) => ({ userId }))
        const matched: Array<{ userId: string }> = []
        for (const raw of opts.requesterIds ?? []) {
          for (const candidate of await routingCandidates(raw)) {
            if (candidates.includes(candidate)) matched.push({ userId: candidate })
          }
        }
        return matched
      }
    }
  }
  prisma.$transaction = async (arg: unknown) =>
    typeof arg === 'function'
      ? (arg as (tx: unknown) => unknown)(prisma)
      : Promise.all(arg as Promise<unknown>[])

  const built = makeCtx(prisma)
  return { ...built, creates: () => creates }
}

test('F-02: group:fulfilled_key from a non-member without an admin token is rejected', async () => {
  const { ctx, sent, creates } = makeGroupWriteCtx({ member: false })
  await handleKeySync(ctx, 'u-attacker', 'd1', {
    event: 'group:fulfilled_key',
    msgId: 'evt-4',
    data: { requesterId: 'u-victim', conversationId: 'c1', encryptedKey: 'opaque' }
  })

  assert.equal(creates(), 0, 'no SYSTEM row may be written')
  assert.equal(
    sent.filter((c) => (c.data as { event?: string }).event === 'session:new_key').length,
    0,
    'the envelope must not be relayed'
  )
})

test('F-02: the group creator (admin capability token) can still distribute the first key to an invite row', async () => {
  const { ctx, sent, creates } = makeGroupWriteCtx({
    member: false,
    adminToken: 'admin-token',
    requesterIds: ['u-invited']
  })
  await handleKeySync(ctx, 'u-creator', 'd1', {
    event: 'group:fulfilled_key',
    msgId: 'evt-5',
    data: {
      requesterId: 'u-invited',
      conversationId: 'c1',
      encryptedKey: 'opaque',
      adminCapabilityToken: 'admin-token'
    }
  })

  assert.equal(creates(), 0, 'sealed delivery does not persist a Message row')
  assert.equal(
    sent.filter((c) => (c.data as { event?: string }).event === 'session:new_key').length,
    1
  )
})

test('F-02: an admin capability token does not bypass the requester membership check', async () => {
  const { ctx, sent, creates } = makeGroupWriteCtx({
    member: false,
    adminToken: 'admin-token',
    requesterIds: ['u-member']
  })
  await handleKeySync(ctx, 'u-creator', 'd1', {
    event: 'group:fulfilled_key',
    msgId: 'evt-5b',
    data: {
      requesterId: 'u-outsider',
      conversationId: 'c1',
      encryptedKey: 'opaque',
      adminCapabilityToken: 'admin-token'
    }
  })

  assert.equal(creates(), 0, 'no SYSTEM row may be written for an outsider')
  assert.equal(
    sent.filter((c) => (c.data as { event?: string }).event === 'session:new_key').length,
    0,
    'the envelope must not be relayed to an outsider'
  )
})

test('F-02: group members may relay key envelopes without persistence', async () => {
  const { ctx, creates, sent } = makeGroupWriteCtx({ member: true })
  await handleKeySync(ctx, 'u-member', 'd1', {
    event: 'group:fulfilled_key',
    msgId: 'evt-6',
    data: { requesterId: 'u-other', conversationId: 'c1', encryptedKey: 'opaque' }
  })
  assert.equal(creates(), 0, 'no Message row is persisted')
  assert.equal(
    sent.filter((c) => (c.data as { event?: string }).event === 'session:new_key').length,
    1
  )
})

test('REG-2: 1:1 session:fulfill_response is relayed when the requester has a session key', async () => {
  const { ctx, sent } = makeCtx({
    userHiddenConversation: { findMany: async () => [], findFirst: async () => null },
    receiptBatch: { findMany: async () => [] },
    sessionKey: {
      findMany: async (args: { where: { device?: { userId?: { in?: string[] } } } }) =>
        (args.where.device?.userId?.in ?? []).map((userId) => ({ device: { userId } }))
    }
  })
  await handleKeySync(ctx, 'u-b', 'd1', {
    event: 'session:fulfill_response',
    msgId: 'evt-8',
    data: {
      requesterId: 'u-a',
      conversationId: 'c1',
      sessionId: 's1',
      encryptedKey: 'opaque'
    }
  })

  const relayed = sent.filter((c) => (c.data as { event?: string }).event === 'session:new_key')
  assert.equal(relayed.length, 1, '1:1 session key recovery must not be silently rejected')
  assert.equal(relayed[0]!.target, 'u-a')
})

test('F-11: session:fulfill_response to a non-peer is rejected', async () => {
  const { ctx, sent } = makeCtx({
    userHiddenConversation: { findMany: async () => [], findFirst: async () => null },
    receiptBatch: { findMany: async () => [] },
    sessionKey: { findMany: async () => [] }
  })
  await handleKeySync(ctx, 'u1', 'd1', {
    event: 'session:fulfill_response',
    msgId: 'evt-7',
    data: {
      requesterId: 'u-stranger',
      conversationId: 'c1',
      sessionId: 's1',
      encryptedKey: 'opaque'
    }
  })

  assert.equal(
    sent.filter((c) => (c.data as { event?: string }).event === 'session:new_key').length,
    0
  )
})
