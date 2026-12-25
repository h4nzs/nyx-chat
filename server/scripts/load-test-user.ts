// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import * as dotenv from 'dotenv'
import path from 'path'
import { fileURLToPath } from 'url'
import argon2 from 'argon2'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
dotenv.config({ path: path.resolve(__dirname, '../.env') })

import { PrismaClient } from '@prisma/client'
import { Pool } from 'pg'
import { PrismaPg } from '@prisma/adapter-pg'
import { hashPassword } from '../src/utils/password.js'
import { conversationScopedTag, pepperedIdentifier } from '../src/utils/atRestSecrets.js'
import { hashGroupToken } from '../src/utils/groupTokens.js'
import { routingIdentity } from '../src/utils/routingIdentity.js'
import {
  deriveExpectedMailboxTag,
  issueMailboxCredential,
  issueMailboxGrant,
  mailboxHandleEpoch,
  type MailboxCredentialDb,
  type MailboxGrantDb
} from '../src/utils/mailboxCredential.js'
import { ppIssueHandleSendCommitments, ppMailboxEpoch } from '../src/utils/privacyPass.js'
import { connectRedis, redisClient } from '../src/lib/redis.js'
import { createHash, randomBytes } from 'node:crypto'

const connectionString = process.env.DATABASE_URL
if (!connectionString) throw new Error('DATABASE_URL is not set.')
if (
  process.env.NODE_ENV === 'production' ||
  (!connectionString.includes('localhost') &&
    !connectionString.includes('127.0.0.1') &&
    !connectionString.includes('postgres'))
) {
  console.error('❌ DANGER: load-test-user is only for a local DB (not production/external).')
  process.exit(1)
}

const pool = new Pool({ connectionString })
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) })

const LOAD_CONVERSATION_ID =
  process.env.NYX_LOAD_CONVERSATION_ID || '4b1b1b1b-1c1c-4d4d-8e8e-000000000001'
const LOAD_DEVICE_ID = process.env.NYX_LOAD_DEVICE_ID || '4b1b1b1b-1c1c-4d4d-8e8e-000000000002'

const USERNAME = process.env.NYX_LOAD_USER || 'k6load'
const PASSWORD = process.env.NYX_LOAD_PASS || 'k6-load-test-pass-123!'
const PEER = process.env.NYX_LOAD_PEER || 'k6peer'

// Must match ARGON_INDEX_CONFIG in web/src/workers/crypto.worker.ts, or login looks broken: the hash is simply not found.
async function clientUsernameHash(username: string): Promise<string> {
  const raw = await argon2.hash(username.toLowerCase(), {
    type: argon2.argon2id,
    memoryCost: 65536,
    timeCost: 3,
    parallelism: 1,
    hashLength: 32,
    salt: Buffer.from('NYX_BLIND_IDX_V1'),
    raw: true
  })
  return raw.toString('base64url')
}

async function main() {
  const usernameHash = await clientUsernameHash(USERNAME)
  // User.usernameHash stores the peppered form; a raw client hash is never found (401).
  const storedUsernameHash = pepperedIdentifier(usernameHash)
  const passwordHash = await hashPassword(PASSWORD)

  const user = await prisma.user.upsert({
    where: { usernameHash: storedUsernameHash },
    update: { passwordHash },
    create: { usernameHash: storedUsernameHash, passwordHash, hasCompletedOnboarding: true },
    select: { id: true }
  })

  // Login answers 404 without a device. The keys are random bytes, not usable crypto.
  const loadDevice = await prisma.device.upsert({
    where: { id: LOAD_DEVICE_ID },
    update: { lastActiveAt: new Date(), userId: user.id },
    create: {
      id: LOAD_DEVICE_ID,
      userId: user.id,
      pqPublicKey: randomBytes(1216),
      signingKeyV2: randomBytes(1952),
      encryptedPrivateKey: Buffer.from('k6-load-test-no-private-key', 'utf8')
    },
    select: { id: true }
  })

  const peerHash = await clientUsernameHash(PEER)
  const storedPeerHash = pepperedIdentifier(peerHash)
  const peer = await prisma.user.upsert({
    where: { usernameHash: storedPeerHash },
    update: {},
    create: { usernameHash: storedPeerHash, passwordHash, hasCompletedOnboarding: true },
    select: { id: true }
  })

  // The mailbox routes never read membership; the conversation is only the seed for
  // the opaque tag/credential pool.
  const conversation = await prisma.conversation.upsert({
    where: { id: LOAD_CONVERSATION_ID },
    update: {},
    create: { id: LOAD_CONVERSATION_ID },
    select: { id: true }
  })

  // One token would hit the 120/min per-token REST budget at 500 VUs, so use a small pool.
  const LOAD_TOKEN_COUNT = Math.max(
    1,
    Math.min(100, Number(process.env.NYX_LOAD_TOKEN_COUNT || 20))
  )
  const loadTokens: string[] = []
  for (let index = 0; index < LOAD_TOKEN_COUNT; index += 1) {
    // The conversation id is in the seed: tokenHash is globally unique, so a per-index seed would collide across conversations.
    const token = createHash('sha256')
      .update(`nyx-load-test-v1:${conversation.id}:${index}`)
      .digest('base64url')
    const memberId = index === 0 ? user.id : `k6-load-member-${index}`
    await prisma.userHiddenConversation.upsert({
      where: { tokenHash: hashGroupToken(token) },
      update: {
        expiresAt: new Date(Date.now() + 30 * 86400_000),
        tokenEpoch: 0,
        readerTag: conversationScopedTag(conversation.id, memberId)
      },
      create: {
        userId: await routingIdentity(memberId),
        conversationId: conversation.id,
        tokenHash: hashGroupToken(token),
        tokenEpoch: 0,
        readerTag: conversationScopedTag(conversation.id, memberId),
        expiresAt: new Date(Date.now() + 30 * 86400_000)
      }
    })
    loadTokens.push(token)
  }

  const mailboxDb = prisma as unknown as MailboxCredentialDb & MailboxGrantDb
  const now = new Date()
  const expiresAt = new Date(now.getTime() + 30 * 86400_000)
  const handleEpoch = mailboxHandleEpoch(now.getTime())
  const ppEpoch = ppMailboxEpoch(now.getTime())
  const tagCount = Math.max(1, Math.min(128, Number(process.env.NYX_LOAD_TAG_COUNT || 64)))
  const maxVus = Math.max(1, Number(process.env.NYX_MAX_VUS || 500))
  const maxIter = Math.max(1, Math.min(64, Number(process.env.NYX_LOAD_MAX_ITER || 32)))
  const runId = process.env.NYX_LOAD_RUN || randomBytes(8).toString('base64url')

  const mailboxTags: Array<{ tag: string; credential: string; grantToken: string }> = []
  for (let index = 0; index < tagCount; index += 1) {
    const tagSeed = createHash('sha256')
      .update(`nyx-load-tag-seed-v1:${conversation.id}:${index}`)
      .digest('base64url')
    const grantToken = createHash('sha256')
      .update(`nyx-load-grant-v1:${conversation.id}:${index}`)
      .digest('base64url')
    const tag = deriveExpectedMailboxTag({ tagSeed, epoch: handleEpoch })
    await issueMailboxGrant(mailboxDb, { grantToken, tagSeed, now, expiresAt })
    const credential = await issueMailboxCredential(mailboxDb, {
      tag,
      epoch: handleEpoch,
      now,
      expiresAt
    })
    mailboxTags.push({ tag, credential: credential.token, grantToken })
  }

  // k6 derives each one-use proof from run/VU/iteration; seed the issued set in Redis.
  const ppTokensByTag = new Map<string, string[]>()
  const runs: Array<{ mode: 'smoke' | 'full'; vus: number }> = [
    { mode: 'smoke', vus: Math.min(maxVus, 5) },
    { mode: 'full', vus: maxVus }
  ]
  for (const run of runs) {
    for (let vu = 1; vu <= run.vus; vu += 1) {
      for (let iter = 0; iter < maxIter; iter += 1) {
        const tag = mailboxTags[(vu - 1 + iter * 13) % mailboxTags.length]!.tag
        const token = createHash('sha256')
          .update(`nyx-load-pp-v1:${runId}:${run.mode}:${tag}:${vu}:${iter}`)
          .digest('base64url')
        const commitment = createHash('sha256')
          .update(Buffer.from(token, 'base64url'))
          .digest('base64url')
        const list = ppTokensByTag.get(tag) ?? []
        list.push(commitment)
        ppTokensByTag.set(tag, list)
      }
    }
  }
  await connectRedis()
  for (const [tag, commitments] of ppTokensByTag) {
    for (let offset = 0; offset < commitments.length; offset += 10) {
      await ppIssueHandleSendCommitments(
        redisClient,
        tag,
        ppEpoch,
        commitments.slice(offset, offset + 10)
      )
    }
  }

  const summary = {
    userId: user.id,
    peerId: peer.id,
    deviceId: loadDevice.id,
    conversationId: conversation.id,
    usernameHash,
    tokenCount: loadTokens.length,
    mailboxTagCount: mailboxTags.length,
    runId
  }

  if (process.argv.includes('--exports')) {
    process.stdout.write(
      [
        `export NYX_USER='${USERNAME}'`,
        `export NYX_PASS='${PASSWORD}'`,
        `export NYX_USERNAME_HASH='${usernameHash}'`,
        `export NYX_CONVERSATION_ID='${conversation.id}'`,
        `export NYX_DEVICE_ID='${loadDevice.id}'`,
        `export NYX_CONVERSATION_TOKEN='${loadTokens[0]}'`,
        `export NYX_CONVERSATION_TOKENS='${JSON.stringify(loadTokens)}'`,
        `export NYX_TOKEN_EPOCH='0'`,
        `export NYX_MAILBOX_TAGS='${JSON.stringify(mailboxTags)}'`,
        `export NYX_LOAD_RUN='${runId}'`,
        ''
      ].join('\n')
    )
  } else {
    console.log('✅ Load-test account, conversation and mailbox pool ready:')
    console.log(JSON.stringify(summary, null, 2))
    console.log('\nRun the load test with:')
    console.log('  eval "$(pnpm --filter nyx-server exec tsx scripts/load-test-user.ts --exports)"')
    console.log('  k6 run scripts/load/relay.k6.js')
    console.log('or without eval:')
    console.log(`  NYX_MAILBOX_TAGS='${JSON.stringify(mailboxTags)}' \\`)
    console.log(`  NYX_LOAD_RUN='${runId}' \\`)
    console.log('  k6 run scripts/load/relay.k6.js')
  }
}

main()
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
  .finally(async () => {
    await prisma.$disconnect()
    await pool.end()
    if (redisClient.isOpen) await redisClient.quit()
  })
