// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import * as dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import argon2 from 'argon2';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env') });

import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { hashPassword } from '../src/utils/password.js';
import { conversationScopedTag, pepperedIdentifier } from '../src/utils/atRestSecrets.js';
import { hashGroupToken } from '../src/utils/groupTokens.js';
import { routingIdentity } from '../src/utils/routingIdentity.js';
import { createHash, randomBytes } from 'node:crypto';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is not set.');
if (
  process.env.NODE_ENV === 'production' ||
  (!connectionString.includes('localhost') &&
    !connectionString.includes('127.0.0.1') &&
    !connectionString.includes('postgres'))
) {
  console.error('❌ DANGER: load-test-user hanya untuk DB lokal (bukan produksi/eksternal).');
  process.exit(1);
}

const pool = new Pool({ connectionString });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

const LOAD_CONVERSATION_ID = process.env.NYX_LOAD_CONVERSATION_ID || '4b1b1b1b-1c1c-4d4d-8e8e-000000000001';
const LOAD_DEVICE_ID = process.env.NYX_LOAD_DEVICE_ID || '4b1b1b1b-1c1c-4d4d-8e8e-000000000002';

const USERNAME = process.env.NYX_LOAD_USER || 'k6load';
const PASSWORD = process.env.NYX_LOAD_PASS || 'k6-load-test-pass-123!';
const PEER = process.env.NYX_LOAD_PEER || 'k6peer';

// Must match ARGON_INDEX_CONFIG in web/src/workers/crypto.worker.ts, or login looks broken: the hash is simply not found.
async function clientUsernameHash(username: string): Promise<string> {
  const raw = await argon2.hash(username.toLowerCase(), {
    type: argon2.argon2id,
    memoryCost: 65536,
    timeCost: 3,
    parallelism: 1,
    hashLength: 32,
    salt: Buffer.from('NYX_BLIND_IDX_V1'),
    raw: true,
  });
  return raw.toString('base64url');
}

async function main() {
  const usernameHash = await clientUsernameHash(USERNAME);
  // User.usernameHash stores the peppered form; a raw client hash is never found (401).
  const storedUsernameHash = pepperedIdentifier(usernameHash);
  const passwordHash = await hashPassword(PASSWORD);

  const user = await prisma.user.upsert({
    where: { usernameHash: storedUsernameHash },
    update: { passwordHash },
    create: { usernameHash: storedUsernameHash, passwordHash, hasCompletedOnboarding: true },
    select: { id: true },
  });

  // Login answers 404 without a device. The keys are random bytes, not usable crypto.
  const loadDevice = await prisma.device.upsert({
    where: { id: LOAD_DEVICE_ID },
    update: { lastActiveAt: new Date(), userId: user.id },
    create: {
      id: LOAD_DEVICE_ID,
      userId: user.id,
      pqPublicKey: randomBytes(1216),
      signingKeyV2: randomBytes(1952),
      encryptedPrivateKey: Buffer.from('k6-load-test-no-private-key', 'utf8'),
    },
    select: { id: true },
  });

  const peerHash = await clientUsernameHash(PEER);
  const storedPeerHash = pepperedIdentifier(peerHash);
  const peer = await prisma.user.upsert({
    where: { usernameHash: storedPeerHash },
    update: {},
    create: { usernameHash: storedPeerHash, passwordHash, hasCompletedOnboarding: true },
    select: { id: true },
  });

  // No roster: POST/GET /api/messages is an opaque mailbox and never reads membership.
  const conversation = await prisma.conversation.upsert({
    where: { id: LOAD_CONVERSATION_ID },
    update: {},
    create: { id: LOAD_CONVERSATION_ID },
    select: { id: true },
  });

  // One token would hit the 120/min per-token REST budget at 500 VUs, so use a small pool.
  const LOAD_TOKEN_COUNT = Math.max(1, Math.min(100, Number(process.env.NYX_LOAD_TOKEN_COUNT || 20)));
  const loadTokens: string[] = [];
  for (let index = 0; index < LOAD_TOKEN_COUNT; index += 1) {
    // The conversation id is in the seed: tokenHash is globally unique, so a per-index seed would collide across conversations.
    const token = createHash('sha256')
      .update(`nyx-load-test-v1:${conversation.id}:${index}`)
      .digest('base64url');
    const memberId = index === 0 ? user.id : `k6-load-member-${index}`;
    await prisma.userHiddenConversation.upsert({
      where: { tokenHash: hashGroupToken(token) },
      update: {
        expiresAt: new Date(Date.now() + 30 * 86400_000),
        tokenEpoch: 0,
        readerTag: conversationScopedTag(conversation.id, memberId),
      },
      create: {
        userId: await routingIdentity(memberId),
        conversationId: conversation.id,
        tokenHash: hashGroupToken(token),
        tokenEpoch: 0,
        readerTag: conversationScopedTag(conversation.id, memberId),
        expiresAt: new Date(Date.now() + 30 * 86400_000),
      },
    });
    loadTokens.push(token);
  }

  const summary = {
    userId: user.id,
    peerId: peer.id,
    deviceId: loadDevice.id,
    conversationId: conversation.id,
    usernameHash,
    tokenCount: loadTokens.length,
  };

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
        '',
      ].join('\n')
    );
  } else {
    console.log('✅ Akun + percakapan load test siap:');
    console.log(JSON.stringify(summary, null, 2));
    console.log('\nJalankan load test dengan:');
    console.log('  eval "$(pnpm --filter nyx-server exec tsx scripts/load-test-user.ts --exports)"');
    console.log('  k6 run scripts/load/relay.k6.js');
    console.log('atau tanpa eval:');
    console.log(`  NYX_CONVERSATION_ID='${conversation.id}' \\`);
    console.log(`  NYX_CONVERSATION_TOKENS='${JSON.stringify(loadTokens)}' \\`);
    console.log('  k6 run scripts/load/relay.k6.js');
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
