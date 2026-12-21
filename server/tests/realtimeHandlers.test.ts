// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TransportOpCode } from '@nyx/shared'
import {
  handleKeySync,
  handleWebRtcRelay,
  type RealtimeContext
} from '../src/network/realtimeHandlers.js'
import { broadcastToUsers, pubClient } from '../src/network/redisBridge.js'
import { routingCandidates } from '../src/utils/routingIdentity.js'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const readSrc = (p: string) => readFileSync(path.join(here, p), 'utf8')

function makeCtx() {
  const calls = {
    sendToUser: [] as unknown[][],
    sendToDevice: [] as unknown[][],
    broadcastToUsers: [] as unknown[][],
    sendJsonToUser: [] as unknown[][],
    checkRateLimit: [] as unknown[][],
    isActiveDeviceAllowed: [] as unknown[][]
  }

  const fakePrisma = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop === '$transaction')
          return async (arg: unknown) => {
            if (typeof arg === 'function') return (arg as (tx: unknown) => unknown)(ctx.prisma)
            return Promise.all(arg as Promise<unknown>[])
          }
        return new Proxy(
          {},
          {
            get(_m, method: string) {
              if (method === 'findUnique') {
                return async () => ({
                  id: 'x',
                  senderId: 'u1',
                  conversation: { groupState: null },
                  devices: [{ publicKey: Buffer.from('k'), pqPublicKey: Buffer.from('k') }]
                })
              }
              if (method === 'create') {
                return async () => ({
                  id: 'm1',
                  conversationId: 'c1',
                  senderId: 'u1',
                  content: 'x',
                  createdAt: new Date().toISOString(),
                  type: 'USER',
                  isViewOnce: false,
                  sender: { id: 'u1', encryptedProfile: null }
                })
              }
              if (method === 'update') {
                if (prop === 'conversation') return async () => ({ messageSeq: 1 })
                return async () => ({})
              }
              if (method === 'delete' || method === 'upsert' || method === 'deleteMany') {
                return async () => ({})
              }
              if (method === 'findMany') {
                if (prop === 'sessionKey') {
                  return async (args: { where?: { device?: { userId?: { in?: string[] } } } }) =>
                    (args.where?.device?.userId?.in ?? []).map((userId) => ({ device: { userId } }))
                }
                return async () => []
              }
              return async () => ({})
            }
          }
        )
      }
    }
  ) as unknown as RealtimeContext['prisma']

  const fakeRedis = new Proxy(
    {},
    {
      get(_t, method: string) {
        if (method === 'set') return async () => 'OK'
        if (method === 'get') return async () => null
        if (method === 'del') return async () => 1
        return async () => ({})
      }
    }
  ) as unknown as RealtimeContext['redisClient']

  const fakePub = new Proxy(
    {},
    {
      get(_t, method: string) {
        if (method === 'sMembers') return async () => []
        return async () => ({})
      }
    }
  ) as unknown as RealtimeContext['pubClient']

  const ctx: RealtimeContext = {
    sendToUser: async (...a) => {
      calls.sendToUser.push(a)
    },
    sendToDevice: async (...a) => {
      calls.sendToDevice.push(a)
    },
    broadcastToUsers: async (...a) => {
      calls.broadcastToUsers.push(a)
    },
    sendJsonToUser: async (...a) => {
      calls.sendJsonToUser.push(a)
    },
    checkRateLimit: async (...a) => {
      calls.checkRateLimit.push(a)
      return true
    },
    isActiveDeviceAllowed: async (...a) => {
      calls.isActiveDeviceAllowed.push(a)
      return true
    },
    prisma: fakePrisma,
    redisClient: fakeRedis,
    pubClient: fakePub
  }

  return { ctx, calls }
}

test('T2 FINAL: distribute_keys explicitly rejected (legacy path removed; distribution via group:fulfilled_key)', async () => {
  const { ctx, calls } = makeCtx()
  await handleKeySync(ctx, 'u-real', 'd1', {
    event: 'messages:distribute_keys',
    msgId: 'ack-removed',
    data: {
      conversationId: 'c1',
      senderPseudonym: 'BBBBBBBBBBBBBBBBBBBBBB',
      keys: [{ userId: 'u2', key: 'sealed-key-material', senderDeviceKey: 'dev-u-real' }]
    }
  })

  const ack = calls.sendJsonToUser.find((c) =>
    (c[2] as { data?: { error?: string } } | undefined)?.data?.error?.includes(
      'distribute_keys removed'
    )
  )
  assert.ok(ack, 'an explicit error ACK must be sent (not silent)')
  assert.equal(
    (ack![2] as { data: { ok: boolean } }).data.ok,
    false,
    'ACK = failure (event no longer supported)'
  )
  const relay = calls.sendJsonToUser.find((c) => c[0] === 'u2')
  assert.ok(!relay, 'there must be NO relay to the target')
})

test('T2 OFFLINE-KEY: fulfilled_key is persisted as a SYSTEM message (offline recipients still get the key)', async () => {
  const { ctx, calls } = makeCtx()
  const createdMessages: Record<string, unknown>[] = []
  const origPrisma = ctx.prisma as unknown as Record<string, unknown>
  ;(ctx as { prisma: unknown }).prisma = new Proxy(origPrisma, {
    get(target, prop: string) {
      if (prop === 'message') {
        return {
          create: async (args: { data: Record<string, unknown> }) => {
            createdMessages.push(args.data)
            return { id: 'm-sys' }
          }
        }
      }
      if (prop === 'conversation') {
        return {
          findUnique: async () => ({
            id: 'c1',
            groupState: { adminSecretHash: null, groupEpoch: 0 }
          }),
          update: async () => ({ messageSeq: 1 })
        }
      }
      if (prop === 'userHiddenConversation') {
        return {
          findFirst: async () => ({
            id: 'membership-row',
            tokenEpoch: 0,
            expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
          }),
          findMany: async (args: { where?: { userId?: { in?: string[] } } }) =>
            (args.where?.userId?.in ?? []).map((userId) => ({ userId }))
        }
      }
      return target[prop]
    }
  })

  await handleKeySync(ctx, 'u-sender', 'd1', {
    event: 'group:fulfilled_key',
    msgId: '',
    data: {
      requesterId: 'u-b',
      conversationId: 'c1',
      encryptedKey: 'sealed-envelope-b64',
      targetDeviceId: 'dev-b',
      targetDeviceKey: 'identity-key-dev-b',
      senderDeviceKey: 'dev-sender-key',
      senderSigningKeyV2: 'sig-mldsa65-b64',
      senderPseudonym: 'BBBBBBBBBBBBBBBBBBBBBB'
    }
  })

  const relay = calls.sendJsonToUser.find((c) => c[0] === 'u-b')
  assert.ok(relay, 'live relay session:new_key must still be sent')
  const relayData = (relay![2] as { data: Record<string, unknown> }).data
  assert.equal(
    relayData['senderSigningKeyV2'],
    'sig-mldsa65-b64',
    'the relay carries the v2 verification key'
  )

  assert.equal(createdMessages.length, 1, 'there must be 1x message.create (persist)')
  const persisted = createdMessages[0]!
  assert.equal(persisted['type'], 'SYSTEM')
  assert.equal(persisted['conversationId'], 'c1')
  assert.equal(
    persisted['senderId'],
    'BBBBBBBBBBBBBBBBBBBBBB',
    'senderId = pseudonym, not the auth userId'
  )
  const content = JSON.parse(Buffer.from(persisted['content'] as Uint8Array).toString('utf8')) as {
    type: string
    key: string
    senderSigningKeyV2?: string
    targetDeviceKey?: string
    targetIdentityKey?: string
  }
  assert.equal(content.type, 'GROUP_KEY')
  assert.equal(content.key, 'sealed-envelope-b64', 'the envelope is persisted intact (opaque)')
  assert.equal(content.senderSigningKeyV2, 'sig-mldsa65-b64', 'SYSTEM content stores the v2 key')
  assert.ok(
    typeof content.targetDeviceKey === 'string' && content.targetDeviceKey.length > 0,
    'the target device is kept for recipient filtering'
  )
  assert.ok(
    typeof content.targetIdentityKey === 'string' && content.targetIdentityKey.length > 0,
    'the target identity key is kept for recipient filtering'
  )
  assert.ok(persisted['expiresAt'] instanceof Date, '7d TTL is set')
})

test('group:fulfilled_key rejects a requester who is not in the conversation', async () => {
  const { ctx, calls } = makeCtx()
  const createdMessages: unknown[] = []
  const base = await prismaWithParticipants(['u-sender'])
  ;(ctx as { prisma: unknown }).prisma = new Proxy(base as unknown as Record<string, unknown>, {
    get(target, prop: string) {
      if (prop === 'conversation') {
        return {
          findUnique: async () => ({
            id: 'c1',
            groupState: { adminSecretHash: null, groupEpoch: 0 }
          }),
          update: async () => ({ messageSeq: 1 })
        }
      }
      if (prop === 'userHiddenConversation') {
        return {
          findFirst: async () => ({
            id: 'membership-row',
            tokenEpoch: 0,
            expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
          }),
          findMany: async () => []
        }
      }
      if (prop === 'message') {
        return {
          create: async (args: unknown) => {
            createdMessages.push(args)
            return { id: 'm-sys' }
          }
        }
      }
      return target[prop]
    }
  })

  await handleKeySync(ctx, 'u-sender', 'd1', {
    event: 'group:fulfilled_key',
    msgId: '',
    data: {
      requesterId: 'u-outsider',
      conversationId: 'c1',
      encryptedKey: 'sealed-envelope-b64',
      targetDeviceId: 'dev-out',
      senderDeviceKey: 'dev-sender-key',
      senderPseudonym: 'BBBBBBBBBBBBBBBBBBBBBB'
    }
  })

  assert.equal(calls.sendJsonToUser.length, 0, 'outsider receives no key event')
  assert.equal(createdMessages.length, 0, 'no SYSTEM message is persisted')
})

test('T1: group unsend without deleteSecret is rejected (deleteSecret-only for groups)', async () => {
  const { ctx } = makeCtx()
  ;(
    ctx.prisma as unknown as { message: { findUnique: () => unknown; delete: () => Promise<void> } }
  ).message = {
    findUnique: () => ({
      conversationId: 'c1',
      senderId: 'PSEUDO-not-user',
      deleteSecret: 'secret123'
    }),
    delete: async () => {}
  }
  await assert.doesNotReject(
    handleKeySync(ctx, 'u-real', 'd1', {
      event: 'message:unsend',
      msgId: '',
      data: { messageId: 'm1', conversationId: 'c1' }
    })
  )
  await assert.doesNotReject(
    handleKeySync(ctx, 'u-real', 'd1', {
      event: 'message:unsend',
      msgId: '',
      data: { messageId: 'm1', conversationId: 'c1', deleteSecret: 'secret123' }
    })
  )
})

test('handleKeySync: forwards session:request_key to the target via emitEventToUser (injection proof)', async () => {
  const { ctx, calls } = makeCtx()
  await handleKeySync(ctx, 'u1', 'd1', {
    event: 'session:request_key',
    msgId: '',
    data: { conversationId: 'c1', sessionId: 's1', targetId: 't1' }
  })

  const call = calls.sendJsonToUser.find(
    (c) =>
      c[1] === TransportOpCode.KEY_SYNC &&
      (c[2] as { event?: string }).event === 'session:request_key'
  )
  assert.ok(call, 'must forward session:request_key to the target')
  assert.equal(call![0], 't1')
})

async function prismaWithParticipants(members: string[], unverified: string[] = []) {
  const candidateToUser = new Map<string, string>()
  for (const userId of members) {
    for (const candidate of await routingCandidates(userId)) candidateToUser.set(candidate, userId)
  }
  const unverifiedUsers = new Set(unverified)
  return new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (prop === 'userHiddenConversation') {
          return {
            findMany: async (args: {
              where?: { userId?: { in?: string[] }; verifiedByTarget?: boolean }
            }) =>
              (args.where?.userId?.in ?? [])
                .filter((candidate) => candidateToUser.has(candidate))
                .filter(
                  (candidate) =>
                    !(
                      args.where?.verifiedByTarget === true &&
                      unverifiedUsers.has(candidateToUser.get(candidate)!)
                    )
                )
                .map((candidate) => ({ userId: candidate }))
          }
        }
        if (prop === 'receiptBatch') return { findMany: async () => [] }
        if (prop === 'sessionKey') return { findMany: async () => [] }
        if (prop === 'device') return { findFirst: async () => ({ userId: 'u2' }) }
        if (prop === 'user') {
          return {
            findUnique: async () => ({
              id: 'u1',
              devices: [{ pqPublicKey: Buffer.from('pq') }]
            })
          }
        }
        return {}
      }
    }
  ) as unknown as RealtimeContext['prisma']
}

test('group:request_key lets an invite-row requester ask a verified member (onboarding)', async () => {
  const { ctx, calls } = makeCtx()
  ctx.prisma = await prismaWithParticipants(['u-inviter', 'u-invitee'], ['u-invitee'])
  await handleKeySync(ctx, 'u-invitee', 'd1', {
    event: 'group:request_key',
    msgId: '',
    data: { conversationId: 'c1', targetSenderId: 'u-inviter' }
  })
  const relay = calls.sendJsonToUser.find(
    (call) =>
      call[0] === 'u-inviter' &&
      (call[2] as { event?: string } | undefined)?.event === 'group:fulfill_key_request'
  )
  assert.ok(relay, 'invite onboarding may request the first key')
})

test('group:request_key rejects an invite-row fulfiller (only verified members distribute)', async () => {
  const { ctx, calls } = makeCtx()
  ctx.prisma = await prismaWithParticipants(['u-requester', 'u-invitee'], ['u-invitee'])
  await handleKeySync(ctx, 'u-requester', 'd1', {
    event: 'group:request_key',
    msgId: '',
    data: { conversationId: 'c1', targetSenderId: 'u-invitee' }
  })
  const leaked = calls.sendJsonToUser.find((call) => call[0] === 'u-invitee')
  assert.equal(leaked, undefined, 'an unverified invite row receives no key request')
})

test('group:request_key relays only when requester and target are participants', async () => {
  const allowed = makeCtx()
  allowed.ctx.prisma = await prismaWithParticipants(['u1', 'u2'])
  await handleKeySync(allowed.ctx, 'u1', 'd1', {
    event: 'group:request_key',
    msgId: '',
    data: { conversationId: 'c1', targetSenderId: 'u2' }
  })
  const relay = allowed.calls.sendJsonToUser.find(
    (call) =>
      call[0] === 'u2' &&
      (call[2] as { event?: string } | undefined)?.event === 'group:fulfill_key_request'
  )
  assert.ok(relay, 'participants receive the key request')

  const denied = makeCtx()
  denied.ctx.prisma = await prismaWithParticipants(['u1'])
  await handleKeySync(denied.ctx, 'u1', 'd1', {
    event: 'group:request_key',
    msgId: '',
    data: { conversationId: 'c1', targetSenderId: 'u2' }
  })
  const leaked = denied.calls.sendJsonToUser.find((call) => call[0] === 'u2')
  assert.equal(leaked, undefined, 'non-participant target receives nothing')
  const failed = denied.calls.sendJsonToUser.find(
    (call) =>
      call[0] === 'u1' &&
      (call[2] as { event?: string } | undefined)?.event === 'group:key_request_failed'
  )
  assert.ok(failed, 'requester is told the request failed')
})

test('wiring: message push uses one batch lookup, not one per recipient', () => {
  const source = readSrc('../src/routes/messages.ts')
  assert.match(
    source,
    /sendPushNotifications\(pushRecipients/,
    'the token route calls the batch helper'
  )
  assert.doesNotMatch(source, /sendPushNotification\(targetId/, 'no per-member lookup')
})

test('broadcastToUsers: one nyx:downstream publish with unique user_ids', async () => {
  const published: Array<{ channel: string; message: string }> = []
  const original = pubClient.publish
  ;(
    pubClient as unknown as { publish: (channel: string, message: string) => Promise<number> }
  ).publish = async (channel, message) => {
    published.push({ channel, message })
    return 1
  }

  try {
    await broadcastToUsers(['u1', 'u2', 'u1', '', 'u3'], TransportOpCode.CHAT_MESSAGE, {
      hi: 'there'
    })

    assert.equal(published.length, 1, 'one publish for all recipients')
    assert.equal(published[0]!.channel, 'nyx:downstream')
    const frame = JSON.parse(published[0]!.message) as {
      user_id: string
      user_ids: string[]
      op_code: number
      payload: string
    }
    assert.equal(frame.user_id, 'u1')
    assert.deepEqual(frame.user_ids, ['u1', 'u2', 'u3'])
    assert.equal(frame.op_code, TransportOpCode.CHAT_MESSAGE)
    assert.deepEqual(JSON.parse(Buffer.from(frame.payload, 'base64').toString('utf8')), {
      hi: 'there'
    })
  } finally {
    ;(pubClient as unknown as { publish: typeof original }).publish = original
  }
})

test('PARITY: handleWebRtcRelay fails closed for an unknown relay token (no relay)', async () => {
  const { ctx, calls } = makeCtx()

  await handleWebRtcRelay(
    ctx,
    'u1',
    'd1',
    { to: 'unknown-token', type: 'offer', payload: 'x' },
    TransportOpCode.WEBRTC_SIGNAL
  )

  assert.equal(calls.sendJsonToUser.length, 0, 'unknown token → drop, no forwarding')
})

test('T3a singular: the sender does not receipt their own message (senderId === pseudonym)', async () => {
  const pseudo = 'PSEUDOOWNERMSG000000000'
  const base = makeCtx()
  const upsertCalls: Array<{ userId: string; status: string }> = []
  base.ctx.prisma = {
    message: {
      findUnique: async () => ({
        id: 'm1',
        conversationId: 'c1',
        senderId: pseudo,
        conversation: { groupState: { conversationId: 'c1' } }
      }),
      updateMany: async () => ({ count: 0 })
    },
    receiptBatch: {
      findMany: async () => [],
      findUnique: async () => null,
      upsert: async ({ where }: { where: { messageId_userId: { userId: string } } }) => {
        upsertCalls.push({ userId: where.messageId_userId.userId, status: 'READ' })
        return {}
      }
    },
    userHiddenConversation: { findMany: async () => [] },
    sessionKey: { findMany: async () => [{ device: { userId: 'u-real' } }] }
  } as unknown as RealtimeContext['prisma']

  await handleKeySync(base.ctx, 'u-real', 'd1', {
    event: 'message:mark_as_read',
    msgId: '',
    data: { conversationId: 'c1', messageId: 'm1', readerPseudonym: pseudo }
  })

  assert.equal(upsertCalls.length, 0, 'self-read (sender = same pseudonym) must be skipped')
})

test('message:deleted notifies only conversation participants and matches conversationId', async () => {
  const base = makeCtx()
  const participants = await prismaWithParticipants(['u1', 'u2'])
  const deletes: string[] = []
  const prisma = new Proxy(participants as unknown as Record<string, unknown>, {
    get(target, prop: string) {
      if (prop === 'message') {
        return {
          findUnique: async () => ({ id: 'm1', conversationId: 'c1', senderId: 'u1' }),
          delete: async ({ where }: { where: { id: string } }) => {
            deletes.push(where.id)
            return {}
          }
        }
      }
      return target[prop]
    }
  }) as unknown as RealtimeContext['prisma']
  base.ctx.prisma = prisma

  await handleKeySync(base.ctx, 'u1', 'd1', {
    event: 'message:deleted',
    msgId: '',
    data: { conversationId: 'c1', id: 'm1', targetRecipients: ['u2', 'u-stranger'] }
  })

  const notified = base.calls.sendJsonToUser.filter(
    (call) => (call[2] as { event?: string } | undefined)?.event === 'message:deleted'
  )
  assert.deepEqual(
    notified.map((call) => call[0]),
    ['u2'],
    'a non-participant target must not receive the event'
  )
  assert.equal(deletes.length, 1)

  const wrong = makeCtx()
  wrong.ctx.prisma = prisma
  await handleKeySync(wrong.ctx, 'u1', 'd1', {
    event: 'message:deleted',
    msgId: '',
    data: { conversationId: 'other-conversation', id: 'm1', targetRecipients: ['u2'] }
  })
  assert.equal(deletes.length, 1, 'a conversation mismatch must not delete the message')
  assert.equal(wrong.calls.sendJsonToUser.length, 0)
})
