// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact admin@nyx-app.my.id.

import * as dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { encodeMessageContent } from '../src/utils/messageContent.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('❌ DATABASE_URL tidak diset — drill tidak punya sumber dump.');
  process.exit(1);
}

const pool = new Pool({ connectionString });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

// Fixed ids keep the drill idempotent and let it compare dump ids with restored ids.
const USER_ID = '11111111-1111-4111-8111-111111111111';
const DEVICE_OLD_ID = '22222222-2222-4222-8222-222222222222';
const DEVICE_NEW_ID = '22222222-2222-4222-8222-222222222223';
const CONVERSATION_ID = '33333333-3333-4333-8333-333333333333';
const MESSAGE_ONE_ID = '44444444-4444-4444-8444-444444444441';
const MESSAGE_TWO_ID = '44444444-4444-4444-8444-444444444442';
// Not a fixed date: the sweeper deletes messages older than 14 days, so a later run could lose the fixture.
const SEED_NOW = Date.now();

const bytes = (size: number, fill: number): Uint8Array => new Uint8Array(size).fill(fill);
// Shape `ENC1:` only: the drill proves the value is unchanged, not that it decrypts.
const sealed = (suffix: string): string =>
  `ENC1:${Buffer.from(`nyx-client-drill-${suffix}`).toString('base64url')}`;
const ciphertext = (suffix: string): string =>
  Buffer.from(`nyx-client-drill-${suffix}`).toString('base64url');

async function main(): Promise<void> {
  // Delete children first (FK order): Message → Device → Conversation → User.
  await prisma.message.deleteMany({ where: { conversationId: CONVERSATION_ID } });
  await prisma.device.deleteMany({ where: { id: { in: [DEVICE_OLD_ID, DEVICE_NEW_ID] } } });
  await prisma.conversation.deleteMany({ where: { id: CONVERSATION_ID } });
  await prisma.user.deleteMany({ where: { id: USER_ID } });

  await prisma.user.create({
    data: {
      id: USER_ID,
      usernameHash: 'drill-user-hash',
      passwordHash: 'drill-password-hash',
      encryptedProfile: sealed('profile'),
      hasCompletedOnboarding: true,
      isVerified: true,
    },
  });

  for (const [id, marker] of [
    [DEVICE_OLD_ID, 1],
    [DEVICE_NEW_ID, 2],
  ] as const) {
    await prisma.device.create({
      data: {
        id,
        userId: USER_ID,
        nameSealed: sealed(`device-${marker}-name`),
        fingerprint: `drill-fingerprint-${marker}`,
        pqPublicKey: bytes(1216, 0x40 + marker),
        signingKeyV2: bytes(1952, 0xc0 + marker),
        encryptedPrivateKey: bytes(64, marker),
      },
    });
  }

  await prisma.conversation.create({
    data: {
      id: CONVERSATION_ID,
      messageSeq: 2,
    },
  });

  await prisma.message.createMany({
    data: [
      {
        id: MESSAGE_ONE_ID,
        conversationId: CONVERSATION_ID,
        senderId: null, // sealed sender: the server does not know the sender
        content: encodeMessageContent(ciphertext('message-1'), 'USER'),
        seq: 1,
        createdAt: new Date(SEED_NOW - 2000),
      },
      {
        id: MESSAGE_TWO_ID,
        conversationId: CONVERSATION_ID,
        senderId: null,
        content: encodeMessageContent(ciphertext('message-2'), 'USER'),
        seq: 2,
        createdAt: new Date(SEED_NOW - 1000),
      },
    ],
  });

  const counts = {
    users: await prisma.user.count({ where: { id: USER_ID } }),
    devices: await prisma.device.count({ where: { userId: USER_ID } }),
    conversations: await prisma.conversation.count({ where: { id: CONVERSATION_ID } }),
    messages: await prisma.message.count({ where: { conversationId: CONVERSATION_ID } }),
  };
  console.log(
    `✅ seed drill: ${counts.users} user, ${counts.devices} perangkat, ` +
      `${counts.conversations} percakapan, ${counts.messages} pesan (content bytea + kolom lain ter-seal).`
  );
}

main()
  .catch((error) => {
    console.error('❌ seed drill gagal:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
