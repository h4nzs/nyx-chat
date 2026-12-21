// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createHash, randomBytes } from 'node:crypto'
import express from 'express'

import { prisma } from '../src/lib/prisma.js'
import { redisClient } from '../src/lib/redis.js'
import {
  CONVERSATION_TOKEN_HEADERS,
  bodyDigestOf,
  conversationProof
} from '../src/utils/conversationAuth.js'
import { hashGroupToken } from '../src/utils/groupTokens.js'
import { ppIssueSendCommitments, type PpIssueRedis } from '../src/utils/privacyPass.js'

const CIPHERTEXT = Buffer.from('nyx-proof-idempotency-test').toString('base64url')
const IDEMPOTENCY_KEY = 'p'.repeat(32)
const CONVERSATION_ID = 'conv-proof-idempotency'
const TOKEN = Buffer.alloc(32, 11).toString('base64url')

function newProof(): string {
  return randomBytes(32).toString('base64url')
}

function commitmentOf(token: string): string {
  return createHash('sha256').update(Buffer.from(token, 'base64url')).digest('base64url')
}

async function withSendRoute(
  run: (helpers: {
    send: (body: Record<string, unknown>) => Promise<Response>
    slots: Map<string, string>
    created: Array<Record<string, unknown>>
  }) => Promise<void>
): Promise<void> {
  const created: Array<Record<string, unknown>> = []
  const slots = new Map<string, string>()
  let seq = 0
  let nextId = 0

  const conversation = prisma.conversation as unknown as Record<string, unknown>
  const hidden = prisma.userHiddenConversation as unknown as Record<string, unknown>
  const receipt = prisma.receiptBatch as unknown as Record<string, unknown>
  const message = prisma.message as unknown as Record<string, unknown>
  const user = prisma.user as unknown as Record<string, unknown>
  const db = prisma as unknown as Record<string, unknown>
  const redis = redisClient as unknown as Record<string, unknown>

  const originals = {
    conversationFindUnique: conversation.findUnique,
    hiddenFindMany: hidden.findMany,
    hiddenFindUnique: hidden.findUnique,
    receiptFindFirst: receipt.findFirst,
    messageFindUnique: message.findUnique,
    userFindUnique: user.findUnique,
    transaction: db.$transaction,
    redisEval: redis.eval,
    redisSet: redis.set,
    redisGet: redis.get,
    redisDel: redis.del,
    redisSetEx: redis.setEx
  }

  const tx = {
    conversation: { update: async () => ({ messageSeq: ++seq }) },
    message: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          ...data,
          id: `msg-${++nextId}`,
          type: 'USER',
          createdAt: new Date(),
          isViewOnce: false
        }
        created.push(row)
        return row
      }
    }
  }

  conversation.findUnique = async () => ({ id: CONVERSATION_ID, groupState: null })
  hidden.findMany = async () => []
  hidden.findUnique = async ({ where }: { where: { tokenHash: string } }) =>
    where.tokenHash === hashGroupToken(TOKEN)
      ? {
          id: 'membership-1',
          conversationId: CONVERSATION_ID,
          tokenEpoch: 0,
          readerTag: 'reader-tag-1',
          expiresAt: new Date(Date.now() + 3_600_000)
        }
      : null
  receipt.findFirst = async () => ({ id: 'receipt-proof' })
  message.findUnique = async ({ where }: { where: { id: string } }) =>
    created.find((row) => row['id'] === where.id) ?? null
  user.findUnique = async () => ({ bannedAt: null, banReason: null })
  db.$transaction = async (arg: unknown) => {
    if (typeof arg === 'function') return (arg as (t: unknown) => unknown)(tx)
    return Promise.all(arg as Promise<unknown>[])
  }

  redis.eval = async () => 1
  redis.set = async (key: string, value: string, options?: { NX?: boolean; EX?: number }) => {
    if (options?.NX && slots.has(key)) return null
    slots.set(key, String(value))
    return 'OK'
  }
  redis.get = async (key: string) => slots.get(key) ?? null
  redis.del = async (key: string) => (slots.delete(key) ? 1 : 0)
  redis.setEx = async () => 'OK'

  const app = express()
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        ;(req as express.Request & { rawBody?: Buffer }).rawBody = buf
      }
    })
  )
  const { default: messagesRouter } = await import('../src/routes/messages.js')
  app.use('/api/messages', messagesRouter)
  app.use(
    (
      error: { status?: number; statusCode?: number; message?: string },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      res.status(error.status ?? error.statusCode ?? 500).json({ error: error.message ?? 'ERROR' })
    }
  )

  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port

  const send = (body: Record<string, unknown>) => {
    const raw = JSON.stringify(body)
    const timestamp = Math.floor(Date.now() / 1000)
    return fetch(`http://127.0.0.1:${port}/api/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [CONVERSATION_TOKEN_HEADERS.token]: TOKEN,
        [CONVERSATION_TOKEN_HEADERS.epoch]: '0',
        [CONVERSATION_TOKEN_HEADERS.time]: String(timestamp),
        [CONVERSATION_TOKEN_HEADERS.proof]: conversationProof(TOKEN, {
          method: 'POST',
          path: '/api/messages',
          bodyDigest: bodyDigestOf(raw),
          timestamp
        })
      },
      body: raw
    })
  }

  try {
    await run({ send, slots, created })
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    )
    conversation.findUnique = originals.conversationFindUnique
    hidden.findMany = originals.hiddenFindMany
    hidden.findUnique = originals.hiddenFindUnique
    receipt.findFirst = originals.receiptFindFirst
    message.findUnique = originals.messageFindUnique
    user.findUnique = originals.userFindUnique
    db.$transaction = originals.transaction
    redis.eval = originals.redisEval
    redis.set = originals.redisSet
    redis.get = originals.redisGet
    redis.del = originals.redisDel
    redis.setEx = originals.redisSetEx
  }
}

test('REST send retry with an already-spent proof returns the stored message', async () => {
  await withSendRoute(async ({ send, slots, created }) => {
    const proof = newProof()
    const issued = await ppIssueSendCommitments(
      redisClient as unknown as PpIssueRedis,
      CONVERSATION_ID,
      0,
      [commitmentOf(proof)]
    )
    assert.equal(issued, 1)

    const body = {
      conversationId: CONVERSATION_ID,
      content: CIPHERTEXT,
      idempotencyKey: IDEMPOTENCY_KEY,
      ppProof: proof
    }

    const first = await send(body)
    const firstBody = (await first.json()) as { id: string }
    assert.equal(first.status, 201)
    assert.equal(created.length, 1)
    assert.equal([...slots.keys()].filter((key) => key.startsWith('pp:send-spent:')).length, 1)

    const retry = await send(body)
    const retryBody = (await retry.json()) as { id: string; error?: string }
    assert.equal(retry.status, 201, 'a retried send must not fail with PP_PROOF_SPENT')
    assert.equal(retryBody.error, undefined)
    assert.equal(retryBody.id, firstBody.id)
    assert.equal(created.length, 1, 'the stored message is returned, not recreated')
    assert.equal(
      [...slots.keys()].filter((key) => key.startsWith('pp:send-spent:')).length,
      1,
      'the retry does not attempt another redemption'
    )
  })
})

test('REST send with an invalid proof releases no pending slot for the retry', async () => {
  await withSendRoute(async ({ send, created }) => {
    const validProof = newProof()
    await ppIssueSendCommitments(redisClient as unknown as PpIssueRedis, CONVERSATION_ID, 0, [
      commitmentOf(validProof)
    ])

    const base = {
      conversationId: CONVERSATION_ID,
      content: CIPHERTEXT,
      idempotencyKey: IDEMPOTENCY_KEY
    }
    const rejected = await send({ ...base, ppProof: newProof() })
    assert.equal(rejected.status, 403)
    assert.equal(((await rejected.json()) as { error: string }).error, 'PP_PROOF_REQUIRED')

    const retry = await send({ ...base, ppProof: validProof })
    const retryBody = (await retry.json()) as { id?: string }
    assert.equal(
      retry.status,
      201,
      'the retry after a rejected proof must not hit SEND_IN_PROGRESS'
    )
    assert.equal(created.length, 1)
    assert.equal(typeof retryBody.id, 'string')
  })
})
