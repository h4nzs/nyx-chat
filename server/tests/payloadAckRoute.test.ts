// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 M] The ack route, driven through the real Express router with a fake
 * Prisma/Redis boundary. Locks the contract the client depends on: the
 * conversation token is required, an ack above `messageSeq` is clamped, and a
 * member who never acked keeps every payload.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';

import { prisma } from '../src/lib/prisma.js';
import { redisClient } from '../src/lib/redis.js';
import {
  CONVERSATION_TOKEN_HEADERS,
  bodyDigestOf,
  conversationProof,
} from '../src/utils/conversationAuth.js';
import { hashGroupToken } from '../src/utils/groupTokens.js';

const CONVERSATION_ID = 'conv-ack';
const TOKEN = Buffer.alloc(32, 7).toString('base64url');
const READER_TAG = 'reader-tag-ack';

interface Harness {
  readers?: string[];
  acks?: Record<string, string>;
  messageSeq?: number;
  locked?: boolean;
  removed?: number;
}

async function withRoute (
  options: Harness,
  run: (request: (body: unknown, headers?: boolean) => Promise<Response>, floors: () => number[]) => Promise<void>,
) {
  const hidden = prisma.userHiddenConversation as unknown as Record<string, unknown>;
  const conversation = prisma.conversation as unknown as Record<string, unknown>;
  const redis = redisClient as unknown as Record<string, unknown>;
  const client = prisma as unknown as Record<string, unknown>;
  const originals = {
    hiddenFindUnique: hidden.findUnique,
    hiddenFindMany: hidden.findMany,
    conversationFindUnique: conversation.findUnique,
    redisEval: redis.eval,
    redisHGetAll: redis.hGetAll,
    transaction: client.$transaction,
  };
  const floors: number[] = [];

  hidden.findUnique = async ({ where }: { where: { tokenHash: string } }) =>
    where.tokenHash === hashGroupToken(TOKEN)
      ? {
          id: 'membership-ack',
          conversationId: CONVERSATION_ID,
          tokenEpoch: 0,
          readerTag: READER_TAG,
          expiresAt: new Date(Date.now() + 3_600_000),
        }
      : null;
  hidden.findMany = async () => (options.readers ?? [READER_TAG]).map((readerTag) => ({ readerTag }));
  conversation.findUnique = async () => ({ messageSeq: options.messageSeq ?? 10 });
  redis.eval = async () => 1;
  redis.hGetAll = async () => options.acks ?? {};

  client.$transaction = async (fn: (tx: unknown) => Promise<unknown>) => fn({
    $queryRaw: async () => [{ locked: options.locked !== false }],
    $executeRaw: async (_strings: TemplateStringsArray, ...values: unknown[]) => {
      floors.push(Number(values[1]));
      return options.removed ?? 2;
    },
  });

  const app = express();
  app.use(express.json({
    verify: (req, _res, buf) => {
      (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
    },
  }));
  const { default: messagesRouter } = await import('../src/routes/messages.js');
  app.use('/api/messages', messagesRouter);
  // Same shape the API's error handler produces, so the test reads the real
  // status code instead of Express's default HTML page.
  app.use((error: { status?: number; statusCode?: number; message?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.status ?? error.statusCode ?? 500).json({ error: error.message ?? 'ERROR' });
  });

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  const request = (body: unknown, withToken = true) => {
    const raw = JSON.stringify(body);
    const timestamp = Math.floor(Date.now() / 1000);
    const path = `/api/messages/${CONVERSATION_ID}/ack`;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (withToken) {
      headers[CONVERSATION_TOKEN_HEADERS.token] = TOKEN;
      headers[CONVERSATION_TOKEN_HEADERS.epoch] = '0';
      headers[CONVERSATION_TOKEN_HEADERS.time] = String(timestamp);
      headers[CONVERSATION_TOKEN_HEADERS.proof] = conversationProof(TOKEN, {
        method: 'POST',
        path,
        bodyDigest: bodyDigestOf(raw),
        timestamp,
      });
    }
    return fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers, body: raw });
  };

  try {
    await run(request, () => floors);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    hidden.findUnique = originals.hiddenFindUnique;
    hidden.findMany = originals.hiddenFindMany;
    conversation.findUnique = originals.conversationFindUnique;
    redis.eval = originals.redisEval;
    redis.hGetAll = originals.redisHGetAll;
    client.$transaction = originals.transaction;
  }
}

test('ack: a value above messageSeq is clamped and the payload is erased', async () => {
  await withRoute({ messageSeq: 5 }, async (request, floors) => {
    const response = await request({ ackedSeq: 9 });
    assert.equal(response.status, 200);
    const body = await response.json() as { ackedSeq: number; floor: number; deleted: number };
    assert.deepEqual(body, { ackedSeq: 5, floor: 5, deleted: 2 });
    assert.deepEqual(floors(), [5]);
  });
});

test('ack: a member who never acked keeps every payload', async () => {
  await withRoute({ readers: [READER_TAG, 'other-member'], acks: {} }, async (request, floors) => {
    const response = await request({ ackedSeq: 4 });
    assert.equal(response.status, 200);
    const body = await response.json() as { floor: number | null; deleted: number };
    assert.equal(body.floor, null);
    assert.equal(body.deleted, 0);
    assert.deepEqual(floors(), []);
  });
});

test('ack: the request needs the conversation token', async () => {
  await withRoute({}, async (request) => {
    const response = await request({ ackedSeq: 3 }, false);
    assert.equal(response.status, 401);
    const body = await response.json() as { error: string };
    assert.match(body.error, /TOKEN_AUTH_REQUIRED/);
  });
});

test('ack: a missing or negative seq is rejected before any lookup', async () => {
  await withRoute({}, async (request, floors) => {
    const missing = await request({});
    assert.equal(missing.status, 400);
    const negative = await request({ ackedSeq: -1 });
    assert.equal(negative.status, 400);
    assert.deepEqual(floors(), []);
  });
});
