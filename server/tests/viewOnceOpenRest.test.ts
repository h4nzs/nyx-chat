// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import express from 'express'

import { prisma } from '../src/lib/prisma.js'
import { redisClient } from '../src/lib/redis.js'
import {
  CONVERSATION_TOKEN_HEADERS,
  bodyDigestOf,
  conversationProof
} from '../src/utils/conversationAuth.js'
import { hashGroupToken } from '../src/utils/groupTokens.js'
import { viewOnceRecipientsKey } from '../src/utils/viewOnceState.js'

const CONVERSATION_ID = 'conv-view-once'
const MESSAGE_ID = 'message-view-once'
const TOKEN = Buffer.alloc(32, 5).toString('base64url')

function tokenRow() {
  return {
    id: 'membership-1',
    conversationId: CONVERSATION_ID,
    tokenEpoch: 0,
    readerTag: 'reader-tag-1',
    expiresAt: new Date(Date.now() + 3_600_000)
  }
}

async function withRoute(
  options: {
    isGroup: boolean
    addressed?: boolean
    recipients?: number
    recipientsPresent?: boolean
  },
  run: (request: (body: unknown) => Promise<Response>, deletes: () => number) => Promise<void>
) {
  const hidden = prisma.userHiddenConversation as unknown as Record<string, unknown>
  const message = prisma.message as unknown as Record<string, unknown>
  const redis = redisClient as unknown as Record<string, unknown>
  const originals = {
    hiddenFindUnique: hidden.findUnique,
    messageFindUnique: message.findUnique,
    messageDelete: message.delete,
    redisEval: redis.eval,
    redisExists: redis.exists,
    redisSIsMember: redis.sIsMember,
    redisTTL: redis.ttl,
    redisMulti: redis.multi
  }
  let deletes = 0
  const recipientsKey = viewOnceRecipientsKey(MESSAGE_ID)

  hidden.findUnique = async ({ where }: { where: { tokenHash: string } }) =>
    where.tokenHash === hashGroupToken(TOKEN) ? tokenRow() : null
  message.findUnique = async ({ where }: { where: { id: string } }) =>
    where.id === MESSAGE_ID
      ? {
          conversationId: CONVERSATION_ID,
          isViewOnce: true,
          expiresAt: new Date(Date.now() + 60_000),
          conversation: { groupState: options.isGroup ? { conversationId: 'c1' } : null }
        }
      : null
  message.delete = async () => {
    deletes += 1
    return {}
  }

  redis.eval = async () => 1
  redis.exists = async (key: string) =>
    key === recipientsKey && options.recipientsPresent !== false ? 1 : 0
  redis.sIsMember = async (key: string, member: string) =>
    key === recipientsKey && options.addressed !== false && member === tokenRow().readerTag ? 1 : 0
  redis.ttl = async () => -1
  redis.multi = () => {
    const queue: Array<() => Promise<unknown>> = []
    const chain = {
      sAdd: (_key: string, _members: string[]) => {
        queue.push(async () => 1)
        return chain
      },
      expire: (_key: string, _seconds: number) => {
        queue.push(async () => 1)
        return chain
      },
      sCard: (key: string) => {
        queue.push(async () => (key === recipientsKey ? (options.recipients ?? 1) : 1))
        return chain
      },
      exec: async () => Promise.all(queue.map((fn) => fn()))
    }
    return chain
  }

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

  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port

  const request = (body: unknown) => {
    const raw = JSON.stringify(body)
    const timestamp = Math.floor(Date.now() / 1000)
    const path = `/api/messages/${CONVERSATION_ID}/view-once-opened`
    return fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [CONVERSATION_TOKEN_HEADERS.token]: TOKEN,
        [CONVERSATION_TOKEN_HEADERS.epoch]: '0',
        [CONVERSATION_TOKEN_HEADERS.time]: String(timestamp),
        [CONVERSATION_TOKEN_HEADERS.proof]: conversationProof(TOKEN, {
          method: 'POST',
          path,
          bodyDigest: bodyDigestOf(raw),
          timestamp
        })
      },
      body: raw
    })
  }

  try {
    await run(request, () => deletes)
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    )
    hidden.findUnique = originals.hiddenFindUnique
    message.findUnique = originals.messageFindUnique
    message.delete = originals.messageDelete
    redis.eval = originals.redisEval
    redis.exists = originals.redisExists
    redis.sIsMember = originals.redisSIsMember
    redis.ttl = originals.redisTTL
    redis.multi = originals.redisMulti
  }
}

test('token open: 1:1 deletes the message on first open', async () => {
  await withRoute({ isGroup: false }, async (request, deletes) => {
    const response = await request({ messageId: MESSAGE_ID })
    assert.equal(response.status, 204)
    assert.equal(deletes(), 1)
  })
})

test('token open: group keeps the row until every recorded recipient opened', async () => {
  await withRoute({ isGroup: true, recipients: 2 }, async (request, deletes) => {
    const response = await request({ messageId: MESSAGE_ID })
    assert.equal(response.status, 204)
    assert.equal(deletes(), 0, 'one recipient is still missing')
  })
})

test('token open: a member who was not a relay target gets 403 and no delete', async () => {
  await withRoute({ isGroup: true, addressed: false }, async (request, deletes) => {
    const response = await request({ messageId: MESSAGE_ID })
    assert.equal(response.status, 403)
    assert.equal(deletes(), 0)
  })
})

test('token open: a group message fails closed when the recipient set is gone', async () => {
  // A Redis flush must not turn "addressed to someone else" into an open.
  await withRoute({ isGroup: true, recipientsPresent: false }, async (request, deletes) => {
    const response = await request({ messageId: MESSAGE_ID })
    assert.equal(response.status, 403)
    assert.equal(deletes(), 0)
  })
})

test('history read fails closed when opened-state Redis read fails', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../src/routes/messages.ts', import.meta.url)),
    'utf8'
  )
  const start = source.indexOf('const viewOnceIds =')
  assert.ok(start > 0)
  const block = source.slice(start, start + 1200)
  assert.doesNotMatch(block, /\.catch\(\(\) => new Set<string>\(\)\)/)
  assert.match(
    block,
    /openedViewOnce = new Set\(viewOnceIds\)/,
    'failure hides every view-once row'
  )
})
