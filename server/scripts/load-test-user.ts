// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/30 §30.15 WS-G(3)] Penyiapan akun + percakapan untuk load test k6.
 *
 * Kenapa perlu skrip ini: `scripts/load/relay.k6.js` butuh (a) `usernameHash`
 * yang **identik dengan nilai klien** (Argon2id, salt statis "NYX_BLIND_IDX_V1",
 * m=64MB/t=3/p=1 → base64url) dan (b) satu `conversationId` nyata. Keduanya
 * tidak bisa dihitung di dalam runtime k6 (Argon2id tidak tersedia di sana).
 *
 * Akun ini HANYA untuk beban lokal: password di-hash dengan `hashPassword` yang
 * sama dengan produksi, dan `usernameHash` dihitung dengan parameter klien yang
 * sama supaya jalur login yang diukur benar-benar jalur nyata (bukan pintasan).
 *
 * Pemakaian (dari root repo):
 *   pnpm --filter nyx-server exec tsx scripts/load-test-user.ts
 *   # lalu:
 *   eval "$(pnpm --filter nyx-server exec tsx scripts/load-test-user.ts --exports)"
 *
 * Pengaman: menolak jalan bila `DATABASE_URL` bukan host lokal — skrip ini
 * membuat baris di DB.
 */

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

/** Id percakapan tetap untuk load test (idempoten, mudah dikenali di DB lokal). */
const LOAD_CONVERSATION_ID = process.env.NYX_LOAD_CONVERSATION_ID || '4b1b1b1b-1c1c-4d4d-8e8e-000000000001';
/** Id perangkat tetap milik akun load test (dikirim k6 sebagai `deviceId`). */
const LOAD_DEVICE_ID = process.env.NYX_LOAD_DEVICE_ID || '4b1b1b1b-1c1c-4d4d-8e8e-000000000002';

const USERNAME = process.env.NYX_LOAD_USER || 'k6load';
const PASSWORD = process.env.NYX_LOAD_PASS || 'k6-load-test-pass-123!';
const PEER = process.env.NYX_LOAD_PEER || 'k6peer';

/**
 * `usernameHash` klien: Argon2id(username.toLowerCase(), "NYX_BLIND_IDX_V1",
 * m=64MB, t=3, p=1, out=32) → base64url tanpa padding. Parameter HARUS sama
 * dengan `ARGON_INDEX_CONFIG` di `web/src/workers/crypto.worker.ts`
 * (`hashUsername`); kalau tidak, login akan tampak gagal karena hash tidak
 * ketemu — bukan karena server bermasalah.
 */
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
  // Kolom `User.usernameHash` menyimpan bentuk TER-PEPPER, bukan hash klien
  // mentah: registrasi menulis `pepperedIdentifier(hashKlien)` dan login
  // mencari kandidat yang sama (R5, docs/28). Menyimpan hash mentah membuat
  // akun tidak pernah ditemukan → 401 "Invalid credentials" (run 42356420274).
  const storedUsernameHash = pepperedIdentifier(usernameHash);
  const passwordHash = await hashPassword(PASSWORD);

  const user = await prisma.user.upsert({
    where: { usernameHash: storedUsernameHash },
    update: { passwordHash },
    create: { usernameHash: storedUsernameHash, passwordHash, hasCompletedOnboarding: true },
    select: { id: true },
  });

  // Perangkat milik akun load test. WAJIB ada: `/api/auth/login` menolak
  // (404 "No device found") bila user belum punya perangkat — dan itu jalur
  // pemulihan, bukan jalur yang ingin diukur. `fingerprint`/`installationTag`
  // sengaja NULL supaya binding hardware tidak memaksa alur recovery saat k6
  // memakai satu device id untuk semua VU (device ini memang bukan perangkat
  // nyata; tidak ada kunci privat yang bisa dipakai — nilainya hanya bentuk).
  // Id-nya TETAP supaya k6 bisa mengirim `deviceId` di body login.
  const loadDevice = await prisma.device.upsert({
    where: { id: LOAD_DEVICE_ID },
    // `userId` ikut diperbarui: bila hash user berubah (mis. perbaikan pepper
    // di run 42356420274 membuat baris user baru), device lama tetap menunjuk
    // user lama dan login menjawab 404 "Specified device not found".
    update: { lastActiveAt: new Date(), userId: user.id },
    create: {
      id: LOAD_DEVICE_ID,
      userId: user.id,
      // Satu identitas per perangkat: panjang harus persis X-Wing (1.216 B)
      // dan ML-DSA-65 (1.952 B); tidak ada kunci klasik lagi di skema.
      pqPublicKey: randomBytes(1216),
      signingKeyV2: randomBytes(1952),
      encryptedPrivateKey: Buffer.from('k6-load-test-no-private-key', 'utf8'),
    },
    select: { id: true },
  });

  // Peer opsional: memberi percakapan dua sisi supaya jalur relay/pengiriman
  // ke penerima (bila `targetRecipients` dipakai) punya tujuan nyata.
  const peerHash = await clientUsernameHash(PEER);
  const storedPeerHash = pepperedIdentifier(peerHash);
  const peer = await prisma.user.upsert({
    where: { usernameHash: storedPeerHash },
    update: {},
    create: { usernameHash: storedPeerHash, passwordHash, hasCompletedOnboarding: true },
    select: { id: true },
  });

  // The load-test account conversation uses a FIXED id so the script is
  // idempotent (running it repeatedly does not pile up conversations).
  //
  // `Conversation` no longer has a `participants` relation and a
  // `UserHiddenConversation` row requires a unique `tokenHash` (client-issued)
  // plus a SEALED `userId` — so the roster is deliberately NOT created here:
  // the relay path under test does not read it (`POST/GET /api/messages` is an
  // opaque mailbox). If a load test ever touches discovery/membership, the
  // roster must be created through the client path that seals identity
  // (`utils/routingIdentity.ts`).
  const conversation = await prisma.conversation.upsert({
    where: { id: LOAD_CONVERSATION_ID },
    update: {},
    create: { id: LOAD_CONVERSATION_ID, isGroup: false },
    select: { id: true },
  });

  // [docs/44 H] The load harness authenticates with conversation tokens, not a
  // session. One token would hit the 120/min per-token REST budget at 500 VUs;
  // a small pool keeps the load on the relay instead of the limiter. Extra rows
  // use sealed synthetic routing ids (only token auth is exercised locally).
  const LOAD_TOKEN_COUNT = Math.max(1, Math.min(100, Number(process.env.NYX_LOAD_TOKEN_COUNT || 20)));
  const loadTokens: string[] = [];
  for (let index = 0; index < LOAD_TOKEN_COUNT; index += 1) {
    // Conversation id is part of the seed: tokenHash is globally unique, so a
    // per-index seed would make a second load conversation reuse the first
    // conversation's membership rows (and every request would be a mismatch).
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
