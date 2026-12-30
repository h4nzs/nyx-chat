// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Content-free mailbox wake-up (docs/45 8D). It looks up capabilities by tag
// and sends a generic notification only; the payload has no identity or content.

import webpush from 'web-push'
import { env } from '../config.js'
import { openAtRest } from './atRestSecrets.js'

export interface MailboxPushSubscription {
  endpoint: string
  keys: { p256dh: string; auth: string }
}

export interface MailboxPushDb {
  mailboxCredential: {
    findMany(args: {
      where: Record<string, unknown>
      select: Record<string, boolean>
    }): Promise<Array<{ id: string; pushSubscription?: string | null }>>
    update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<unknown>
  }
}

export const MAILBOX_WAKEUP_PAYLOAD = {
  title: 'NYX',
  body: 'New encrypted message',
  type: 'GENERIC_MESSAGE',
  data: { mailbox: true }
} as const

export const MAILBOX_REALTIME_WAKE_CHANNEL = 'nyx:mailbox-wake'

// A whisper must not trigger a notification on the recipient device. Open tabs
// still get the realtime wake so the message syncs immediately.
export function shouldDeliverMailboxPush(silent: boolean | undefined): boolean {
  return silent !== true
}

export interface MailboxWakePublisher {
  publish(channel: string, message: string): Promise<unknown>
}

export async function publishMailboxWake(
  publisher: MailboxWakePublisher,
  tags: readonly string[]
): Promise<void> {
  const uniqueTags = [...new Set(tags)]
  if (uniqueTags.length === 0) return
  await publisher.publish(MAILBOX_REALTIME_WAKE_CHANNEL, JSON.stringify({ tags: uniqueTags }))
}

function parseSubscription(raw: string): MailboxPushSubscription | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (
      typeof parsed.endpoint !== 'string' ||
      !parsed.endpoint.startsWith('https://') ||
      typeof parsed.p256dh !== 'string' ||
      typeof parsed.auth !== 'string'
    ) {
      return null
    }
    return {
      endpoint: parsed.endpoint,
      keys: { p256dh: parsed.p256dh, auth: parsed.auth }
    }
  } catch {
    return null
  }
}

export async function deliverMailboxWakeups(
  db: MailboxPushDb,
  tags: readonly string[],
  options: {
    enabled?: boolean
    now?: Date
    send?: (subscription: MailboxPushSubscription, payload: string) => Promise<void>
  } = {}
): Promise<number> {
  const enabled = options.enabled ?? env.mailboxPushWakeupEnabled
  if (!enabled || tags.length === 0) return 0
  if (!env.vapidPublicKey || !env.vapidPrivateKey) return 0

  const now = options.now ?? new Date()
  const send =
    options.send ??
    ((subscription: MailboxPushSubscription, payload: string) =>
      webpush.sendNotification(subscription, payload))

  let sent = 0
  try {
    const rows = await db.mailboxCredential.findMany({
      where: {
        tag: { in: [...new Set(tags)] },
        expiresAt: { gt: now },
        pushSubscription: { not: null }
      },
      select: { id: true, pushSubscription: true }
    })
    for (const row of rows) {
      if (!row.pushSubscription) continue
      const opened = await openAtRest(row.pushSubscription).catch(() => null)
      if (!opened) continue
      const subscription = parseSubscription(opened)
      if (!subscription) continue
      try {
        await send(subscription, JSON.stringify(MAILBOX_WAKEUP_PAYLOAD))
        sent += 1
      } catch (error) {
        const statusCode =
          typeof error === 'object' && error !== null && 'statusCode' in error
            ? (error as Record<string, unknown>).statusCode
            : undefined
        if (statusCode === 404 || statusCode === 410) {
          await db.mailboxCredential
            .update({ where: { id: row.id }, data: { pushSubscription: null } })
            .catch(() => {})
        }
      }
    }
  } catch {
    return sent
  }
  return sent
}
