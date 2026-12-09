// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [C9] `POST /api/messages` idempotensi lewat HTTP sungguhan.
 *
 * Yang dibuktikan: retry dengan `idempotencyKey` yang sama mengembalikan pesan
 * yang SUDAH tersimpan dan tidak memanggil `message.create` dua kali. Fake
 * Prisma/Redis hanya menggantikan dependency di boundary; rute, validasi Zod,
 * middleware auth palsu, dan respons HTTP tetap yang dijalankan.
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

const CIPHERTEXT = Buffer.from('nyx-idempotency-test').toString('base64url')
const IDEMPOTENCY_KEY = 'k'.repeat(32)
const CONVERSATION_ID = 'conv-1'

test('C9 HTTP: retry idempotencyKey sama tidak membuat pesan kedua', async () => {
  const created: Array<Record<string, unknown>> = []
  const slots = new Map<string, string>()
  let seq = 0
  let nextId = 0

  // Fake hanya di method yang disentuh jalur POST tanpa targetRecipients.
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
    receiptFindFirst: receipt.findFirst,
    messageFindUnique: message.findUnique,
    userFindUnique: user.findUnique,
    transaction: db.$transaction,
    redisEval: redis.eval,
    redisSet: redis.set,
    redisGet: redis.get,
    redisDel: redis.del,
    redisSetEx: redis.setEx,
  }

  const tx = {
    conversation: {
      update: async () => ({ messageSeq: ++seq }),
    },
    message: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          ...data,
          id: `msg-${++nextId}`,
          type: 'USER',
          createdAt: new Date(),
          isViewOnce: false,
        }
        created.push(row)
        return row
      },
    },
  }

  conversation.findUnique = async () => ({ id: CONVERSATION_ID, isGroup: false, groupEpoch: 0 })
  hidden.findMany = async () => []
  receipt.findFirst = async () => ({ id: 'receipt-proof' })
  message.findUnique = async ({ where }: { where: { id: string } }) =>
    created.find((row) => row['id'] === where.id) ?? null
  // Gerbang ban: user ini tidak di-ban (fake tidak menyentuh Postgres).
  user.findUnique = async () => ({ bannedAt: null, banReason: null })
  db.$transaction = async (arg: unknown) => {
    if (typeof arg === 'function') return (arg as (t: unknown) => unknown)(tx)
    return Promise.all(arg as Promise<unknown>[])
  }

  redis.eval = async () => 1
  redis.set = async (key: string, value: string, options?: { NX?: boolean }) => {
    if (options?.NX && slots.has(key)) return null
    slots.set(key, String(value))
    return 'OK'
  }
  redis.get = async (key: string) => slots.get(key) ?? null
  redis.del = async (key: string) => (slots.delete(key) ? 1 : 0)
  redis.setEx = async () => 'OK'

  const app = express()
  app.use(express.json())
  const { default: messagesRouter } = await import('../src/routes/messages.js')
  app.use('/api/messages', messagesRouter)

  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port

  try {
    const token = jwt.sign({ id: 'user-1' }, env.jwtSecret, { expiresIn: '1h' })
    const send = () => fetch(`http://127.0.0.1:${port}/api/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        conversationId: CONVERSATION_ID,
        content: CIPHERTEXT,
        idempotencyKey: IDEMPOTENCY_KEY,
      }),
    })

    const first = await send()
    const firstBody = await first.json() as { id: string; content: string }
    assert.equal(first.status, 201)
    assert.equal(firstBody.content, CIPHERTEXT)

    const second = await send()
    const secondBody = await second.json() as { id: string; content: string }
    assert.equal(second.status, 201)
    assert.equal(secondBody.id, firstBody.id, 'retry mengembalikan id pesan yang sama')
    assert.equal(secondBody.content, CIPHERTEXT)
    assert.equal(created.length, 1, 'message.create hanya sekali')
    assert.equal(slots.size, 1, 'satu slot dedupe')
    assert.match([...slots.keys()][0]!, /^nyx:rest_send:/)
    assert.equal([...slots.keys()][0]!.includes('user-1'), false, 'key Redis tidak memuat userId mentah')
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
    conversation.findUnique = originals.conversationFindUnique
    hidden.findMany = originals.hiddenFindMany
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
})
