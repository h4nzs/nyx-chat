// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { env } from '../src/config.js'
import { sealAtRest } from '../src/utils/atRestSecrets.js'
import {
  MAILBOX_REALTIME_WAKE_CHANNEL,
  MAILBOX_WAKEUP_PAYLOAD,
  deliverMailboxWakeups,
  publishMailboxWake,
  shouldDeliverMailboxPush,
  type MailboxPushSubscription
} from '../src/utils/mailboxPush.js'

const subscription: MailboxPushSubscription = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
  keys: { p256dh: 'p256dh-value', auth: 'auth-value' }
}
const storedSubscription = {
  endpoint: subscription.endpoint,
  p256dh: subscription.keys.p256dh,
  auth: subscription.keys.auth
}

async function withVapid<T>(fn: () => Promise<T>): Promise<T> {
  const prevPublic = env.vapidPublicKey
  const prevPrivate = env.vapidPrivateKey
  env.vapidPublicKey = 'test-public-key'
  env.vapidPrivateKey = 'test-private-key'
  try {
    return await fn()
  } finally {
    env.vapidPublicKey = prevPublic
    env.vapidPrivateKey = prevPrivate
  }
}

test('wake-up payload is content-free and contains no identity or message data', () => {
  const serialized = JSON.stringify(MAILBOX_WAKEUP_PAYLOAD)
  assert.deepEqual(MAILBOX_WAKEUP_PAYLOAD, {
    title: 'NYX',
    body: 'New encrypted message',
    type: 'GENERIC_MESSAGE',
    data: { mailbox: true }
  })
  assert.equal(serialized.includes('userId'), false)
  assert.equal(serialized.includes('conversationId'), false)
})

test('publishMailboxWake: publishes unique tags on the content-free realtime channel', async () => {
  const calls: Array<{ channel: string; message: string }> = []
  const tagA = 'A'.repeat(43)
  const tagB = 'B'.repeat(43)
  await publishMailboxWake(
    {
      async publish(channel: string, message: string) {
        calls.push({ channel, message })
        return 1
      }
    },
    [tagA, tagA, tagB]
  )
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.channel, MAILBOX_REALTIME_WAKE_CHANNEL)
  assert.deepEqual(JSON.parse(calls[0]!.message), { tags: [tagA, tagB] })
  assert.equal(calls[0]!.message.includes('userId'), false)
  assert.equal(calls[0]!.message.includes('conversationId'), false)
})

test('shouldDeliverMailboxPush: a whisper skips the notification push', () => {
  assert.equal(shouldDeliverMailboxPush(true), false)
  assert.equal(shouldDeliverMailboxPush(false), true)
  assert.equal(shouldDeliverMailboxPush(undefined), true)
})

test('deliverMailboxWakeups: disabled switch sends nothing and skips DB', async () => {
  let queried = false
  const db = {
    mailboxCredential: {
      async findMany() {
        queried = true
        return []
      },
      async update() {
        return null
      }
    }
  }
  const sent = await deliverMailboxWakeups(db, ['A'.repeat(43)], {
    enabled: false,
    send: async () => {}
  })
  assert.equal(sent, 0)
  assert.equal(queried, false)
})

test('deliverMailboxWakeups: sends only the generic payload and clears 410 subscriptions', async () => {
  const sealed = await sealAtRest(JSON.stringify(storedSubscription))
  const rows = [
    { id: 'row-ok', pushSubscription: sealed },
    { id: 'row-gone', pushSubscription: sealed }
  ]
  const updates: Array<{ id: string; data: Record<string, unknown> }> = []
  const db = {
    mailboxCredential: {
      async findMany() {
        return rows
      },
      async update(args: { where: { id: string }; data: Record<string, unknown> }) {
        updates.push({ id: args.where.id, data: args.data })
        return null
      }
    }
  }
  const calls: Array<{ subscription: MailboxPushSubscription; payload: string }> = []
  const sent = await withVapid(() =>
    deliverMailboxWakeups(db, ['A'.repeat(43)], {
      enabled: true,
      send: async (sub, payload) => {
        calls.push({ subscription: sub, payload })
        if (calls.length === 2) {
          const error = Object.assign(new Error('gone'), { statusCode: 410 })
          throw error
        }
      }
    })
  )
  assert.equal(sent, 1)
  assert.equal(calls.length, 2)
  assert.equal(calls[0]!.payload, JSON.stringify(MAILBOX_WAKEUP_PAYLOAD))
  assert.deepEqual(calls[0]!.subscription, subscription)
  assert.deepEqual(updates, [{ id: 'row-gone', data: { pushSubscription: null } }])
})
