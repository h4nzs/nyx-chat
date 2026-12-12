// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 §44.19 K] Dump-replay drill: write through the real API, dump the
 * database, then audit the dump for raw identifiers and cross-conversation
 * links.
 *
 * Why a separate drill: `privacy-dump-audit.ts` seeds rows directly with
 * Prisma, so it proves the at-rest helpers. This drill proves the same property
 * for rows the real write path created: the conversation token, the proof, the
 * send route, the group release path, and the fetch route all run before the
 * dump is taken. If a new column starts storing an identifier, the audit fails.
 *
 * Usage (local DB + running API, never production):
 *   pnpm --filter nyx-server exec tsx scripts/dump-replay-drill.ts
 *   NYX_DRILL_BASE_URL=http://127.0.0.1:4000 ...   # default
 *
 * The drill creates only rows it can name (`runId`), and deletes them in the
 * `finally` block. It never runs `db push` and never touches existing data.
 */

import * as dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env') });

import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  auditDumpComprehensive,
  auditPassed,
  formatAuditReport,
  parseCopySections,
  columnValues,
  type DumpAuditContext,
} from '../src/utils/dumpAudit.js';
import { conversationScopedTag, hashCredentialToken, sealAtRest } from '../src/utils/atRestSecrets.js';
import { routingIdentity } from '../src/utils/routingIdentity.js';
import { bodyDigestOf, conversationProof } from '../src/utils/conversationAuth.js';
import { messageTimeBucket } from '../src/utils/temporalBucket.js';

const BASE_URL = (process.env.NYX_DRILL_BASE_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
const MESSAGES_PER_CONVERSATION = 3;

const connectionString = process.env.DIRECT_URL || process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL / DIRECT_URL is not set.');

function assertLocalDatabase(url: string): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refused: NODE_ENV=production. The drill only touches a development database.');
  }
  if (!/localhost|127\.0\.0\.1/.test(url)) {
    throw new Error('Refused: DATABASE_URL is not a local host. The drill seeds rows and takes a dump.');
  }
}

/**
 * libpq credentials as environment variables. Passing the URL as an argv entry
 * would expose the password in the process list; `pg_dump` reads these instead.
 * Prisma-only parameters (`?schema=public`) are not forwarded.
 */
function pgEnvFromUrl(raw: string): NodeJS.ProcessEnv {
  const url = new URL(raw);
  const env: NodeJS.ProcessEnv = {
    PGHOST: url.hostname,
    PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.replace(/^\//, '')),
  };
  const sslmode = url.searchParams.get('sslmode');
  if (sslmode) env.PGSSLMODE = sslmode;
  return env;
}

interface DrillConversation {
  id: string;
  token: string;
  isGroup: boolean;
}

interface DrillSeed {
  userIds: string[];
  conversations: DrillConversation[];
  messageIds: string[];
}

async function sendMessage(conversation: DrillConversation, body: Record<string, unknown>): Promise<string> {
  const raw = JSON.stringify(body);
  const timestamp = Math.floor(Date.now() / 1000);
  const path = '/api/messages';
  const response = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Nyx-Conversation-Token': conversation.token,
      'X-Nyx-Token-Epoch': '0',
      'X-Nyx-Token-Time': String(timestamp),
      'X-Nyx-Token-Proof': conversationProof(conversation.token, {
        method: 'POST',
        path,
        bodyDigest: bodyDigestOf(raw),
        timestamp,
      }),
    },
    body: raw,
  });
  if (response.status !== 201) {
    throw new Error(`POST /api/messages answered ${response.status}: ${await response.text()}`);
  }
  const payload = (await response.json()) as { id?: string };
  if (!payload.id) throw new Error('POST /api/messages returned no message id.');
  return payload.id;
}

async function fetchPage(conversation: DrillConversation): Promise<number> {
  const timestamp = Math.floor(Date.now() / 1000);
  const path = `/api/messages/${conversation.id}`;
  const response = await fetch(`${BASE_URL}${path}?limit=50`, {
    method: 'GET',
    headers: {
      'X-Nyx-Conversation-Token': conversation.token,
      'X-Nyx-Token-Epoch': '0',
      'X-Nyx-Token-Time': String(timestamp),
      'X-Nyx-Token-Proof': conversationProof(conversation.token, {
        method: 'GET',
        path,
        bodyDigest: bodyDigestOf(''),
        timestamp,
      }),
    },
  });
  if (response.status !== 200) {
    throw new Error(`GET ${path} answered ${response.status}: ${await response.text()}`);
  }
  const payload = (await response.json()) as { messages?: unknown[] };
  return Array.isArray(payload.messages) ? payload.messages.length : 0;
}

async function main(): Promise<number> {
  assertLocalDatabase(connectionString!);
  const pool = new Pool({ connectionString });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  const runId = randomUUID().slice(0, 8);
  const dumpFile = path.join(tmpdir(), `nyx-dump-replay-${runId}.sql`);

  const seed: DrillSeed = {
    userIds: [randomUUID(), randomUUID()],
    conversations: [
      { id: randomUUID(), token: randomBytes(32).toString('base64url'), isGroup: false },
      { id: randomUUID(), token: randomBytes(32).toString('base64url'), isGroup: true },
    ],
    messageIds: [],
  };

  try {
    console.log(`=== Dump-replay drill (run ${runId}) ===`);
    console.log(`API: ${BASE_URL}`);

    for (const conversation of seed.conversations) {
      await prisma.conversation.create({
        data: {
          id: conversation.id,
          createdAt: messageTimeBucket(),
          ...(conversation.isGroup
            ? {
                groupState: {
                  create: {
                    encryptedMetadata: 'drill-opaque-metadata',
                    authSecret: hashCredentialToken(conversation.token),
                    groupTokenExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
                    epochRotatedAt: new Date(),
                    adminSecretHash: hashCredentialToken(randomBytes(32).toString('hex')),
                  },
                },
              }
            : {}),
        },
      });
      for (const [index, userId] of seed.userIds.entries()) {
        await prisma.userHiddenConversation.create({
          data: {
            userId: await routingIdentity(userId),
            conversationId: conversation.id,
            // One member holds the token the API call uses; the other only needs
            // a row so the dump has two sides to compare.
            tokenHash: hashCredentialToken(index === 0 ? conversation.token : randomBytes(32).toString('base64url')),
            tokenEpoch: 0,
            readerTag: conversationScopedTag(conversation.id, userId),
            expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          },
        });
      }
    }

    // Write through the real API: token auth, proof, route, relay path.
    for (const conversation of seed.conversations) {
      for (let index = 0; index < MESSAGES_PER_CONVERSATION; index += 1) {
        seed.messageIds.push(await sendMessage(conversation, {
          conversationId: conversation.id,
          content: `drill-${runId}-${index}-ciphertext`,
          tempId: `drill-${runId}-${index}`,
        }));
      }
      const fetched = await fetchPage(conversation);
      console.log(`  ${conversation.isGroup ? 'group' : '1:1'} ${conversation.id}: ${fetched} message(s) read back`);
    }

    const { stdout } = await execFileAsync('pg_dump', [
      '--data-only', '--no-owner', '--no-privileges',
    ], {
      maxBuffer: 256 * 1024 * 1024,
      env: { ...process.env, ...pgEnvFromUrl(connectionString!) },
    });
    // The dump holds seeded ciphertext and sealed rows: keep it owner-only.
    await writeFile(dumpFile, stdout, { encoding: 'utf8', mode: 0o600 });
    console.log(`dump: ${dumpFile} (${stdout.length} bytes)`);

    const ctx: DumpAuditContext = { userIds: seed.userIds, messageIds: seed.messageIds };
    const findings = auditDumpComprehensive(stdout, ctx);

    // Positive control: rows must exist in sealed form, or the audit is vacuous.
    const sections = parseCopySections(stdout);
    const sealedAlice = await sealAtRest(seed.userIds[0]!);
    const membershipValues = columnValues(sections, 'UserHiddenConversation', 'userId');
    findings.push({
      rule: 'positive-control.sealed-membership-present',
      ok: membershipValues.includes(sealedAlice),
      detail: membershipValues.length === 0
        ? 'no membership row in the dump - the audit would be vacuous'
        : 'membership rows are sealed, not raw user ids',
    });

    // `Message.senderId` is only populated on the group path (a conversation
    // scoped pseudonym); 1:1 token sends store NULL. A dump with no group
    // message would pass the senderId scoping check vacuously.
    const senderValues = columnValues(sections, 'Message', 'senderId');
    findings.push({
      rule: 'positive-control.group-sender-pseudonym-present',
      ok: senderValues.length > 0,
      detail: senderValues.length === 0
        ? 'no group sender pseudonym in the dump - the senderId check would be vacuous'
        : 'group sender pseudonyms are conversation-scoped',
    });

    console.log('\n=== Result ===');
    console.log(formatAuditReport(findings));
    return auditPassed(findings) ? 0 : 1;
  } finally {
    await unlink(dumpFile).catch(() => {});
    const conversationIds = seed.conversations.map((conversation) => conversation.id);
    await prisma.message.deleteMany({ where: { conversationId: { in: conversationIds } } }).catch(() => {});
    await prisma.userHiddenConversation.deleteMany({ where: { conversationId: { in: conversationIds } } }).catch(() => {});
    await prisma.conversation.deleteMany({ where: { id: { in: conversationIds } } }).catch(() => {});
    await prisma.$disconnect().catch(() => {});
    await pool.end().catch(() => {});
  }
}

process.exitCode = await main();
