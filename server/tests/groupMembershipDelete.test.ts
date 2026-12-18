// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'

import { prisma } from '../src/lib/prisma.js'
import { TOKEN_REFRESH_GRACE_MS } from '../src/utils/groupTokens.js'

const TOKEN = 'A'.repeat(43)

test('membership revoke rejects an expired member token without deleting the row', async () => {
  const hidden = prisma.userHiddenConversation as unknown as Record<string, unknown>
  const conversation = prisma.conversation as unknown as Record<string, unknown>
  const originals = {
    hiddenFindUnique: hidden.findUnique,
    conversationFindUnique: conversation.findUnique,
    hiddenDelete: hidden.delete
  }
  let deleted = 0

  hidden.findUnique = async () => ({
    id: 'membership-1',
    conversationId: 'conv-1',
    tokenEpoch: 1,
    expiresAt: new Date(Date.now() - TOKEN_REFRESH_GRACE_MS - 1000)
  })
  conversation.findUnique = async () => ({
    id: 'conv-1',
    groupState: { groupEpoch: 1 }
  })
  hidden.delete = async () => {
    deleted += 1
    return {}
  }

  const app = express()
  app.use(express.json())
  const { default: groupsRouter } = await import('../src/routes/groups.js')
  app.use('/api/groups', groupsRouter)
  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port

  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/groups/conv-1/membership`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: TOKEN })
    })
    const body = (await res.json()) as { error?: string }
    assert.equal(res.status, 410)
    assert.equal(body.error, 'TOKEN_STALE')
    assert.equal(deleted, 0, 'a stale token must not delete the membership row')
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    )
    hidden.findUnique = originals.hiddenFindUnique
    conversation.findUnique = originals.conversationFindUnique
    hidden.delete = originals.hiddenDelete
  }
})
