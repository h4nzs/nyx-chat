// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import * as dotenv from 'dotenv'
import path from 'path'
import { fileURLToPath } from 'url'
import { PrismaClient } from '@prisma/client'
import { Pool } from 'pg'
import { PrismaPg } from '@prisma/adapter-pg'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
dotenv.config({ path: path.resolve(__dirname, '../.env') })

const connectionString = process.env.DATABASE_URL
if (!connectionString) {
  console.error('❌ DATABASE_URL is not set — the drill has no dump source.')
  process.exit(1)
}

const pool = new Pool({ connectionString })
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) })

// Fixed ids keep the drill idempotent and let it compare dump ids with restored ids.
const USER_ID = '11111111-1111-4111-8111-111111111111'
const DEVICE_OLD_ID = '22222222-2222-4222-8222-222222222222'
const DEVICE_NEW_ID = '22222222-2222-4222-8222-222222222223'
const CONVERSATION_ID = '33333333-3333-4333-8333-333333333333'
const MAILBOX_TAG = 'client-drill-recipient-tag-000000000000000'
const MAILBOX_TAG_2 = 'client-drill-recipient-tag-000000000000001'

const bytes = (size: number, fill: number): Uint8Array => new Uint8Array(size).fill(fill)
// Shape `ENC1:` only: the drill proves the value is unchanged, not that it decrypts.
const sealed = (suffix: string): string =>
  `ENC1:${Buffer.from(`nyx-client-drill-${suffix}`).toString('base64url')}`
const ciphertext = (suffix: string): string =>
  Buffer.from(`nyx-client-drill-${suffix}`).toString('base64url')

async function main(): Promise<void> {
  // Delete children first (FK order): MailboxItem → Device → Conversation → User.
  await prisma.mailboxItem.deleteMany({
    where: { recipientTag: { in: [MAILBOX_TAG, MAILBOX_TAG_2] } }
  })
  await prisma.device.deleteMany({ where: { id: { in: [DEVICE_OLD_ID, DEVICE_NEW_ID] } } })
  await prisma.conversation.deleteMany({ where: { id: CONVERSATION_ID } })
  await prisma.user.deleteMany({ where: { id: USER_ID } })

  await prisma.user.create({
    data: {
      id: USER_ID,
      usernameHash: 'drill-user-hash',
      passwordHash: 'drill-password-hash',
      encryptedProfile: sealed('profile'),
      hasCompletedOnboarding: true,
      isVerified: true
    }
  })

  for (const [id, marker] of [
    [DEVICE_OLD_ID, 1],
    [DEVICE_NEW_ID, 2]
  ] as const) {
    await prisma.device.create({
      data: {
        id,
        userId: USER_ID,
        nameSealed: sealed(`device-${marker}-name`),
        fingerprint: `drill-fingerprint-${marker}`,
        pqPublicKey: bytes(1216, 0x40 + marker),
        signingKeyV2: bytes(1952, 0xc0 + marker),
        encryptedPrivateKey: bytes(64, marker)
      }
    })
  }

  await prisma.conversation.create({
    data: {
      id: CONVERSATION_ID,
      messageSeq: 2
    }
  })

  const mailboxAt = new Date(Math.floor(Date.now() / 900_000) * 900_000)
  await prisma.mailboxItem.createMany({
    data: [
      {
        recipientTag: MAILBOX_TAG,
        kind: 'MESSAGE',
        payload: ciphertext('message-1'),
        createdAtBucket: Math.floor(mailboxAt.getTime() / 900_000),
        expiresAt: new Date(mailboxAt.getTime() + 7 * 24 * 60 * 60 * 1000)
      },
      {
        recipientTag: MAILBOX_TAG_2,
        kind: 'MESSAGE',
        payload: ciphertext('message-2'),
        createdAtBucket: Math.floor(mailboxAt.getTime() / 900_000),
        expiresAt: new Date(mailboxAt.getTime() + 7 * 24 * 60 * 60 * 1000)
      }
    ]
  })

  const counts = {
    users: await prisma.user.count({ where: { id: USER_ID } }),
    devices: await prisma.device.count({ where: { userId: USER_ID } }),
    conversations: await prisma.conversation.count({ where: { id: CONVERSATION_ID } }),
    messages: await prisma.mailboxItem.count({
      where: { recipientTag: { in: [MAILBOX_TAG, MAILBOX_TAG_2] } }
    })
  }
  console.log(
    `✅ seed drill: ${counts.users} users, ${counts.devices} devices, ` +
      `${counts.conversations} conversations, ${counts.messages} mailbox items (opaque sealed payloads).`
  )
}

main()
  .catch((error) => {
    console.error('❌ seed drill failed:', error)
    process.exitCode = 1
  })
  .finally(async () => {
    await prisma.$disconnect()
    await pool.end()
  })
