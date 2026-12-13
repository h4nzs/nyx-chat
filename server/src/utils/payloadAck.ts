// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// Ciphertext is erased only after every member acked the seq; no ack, no deletion.

import { MEMBERSHIP_ROW_GRACE_MS } from './groupTokens.js';
import { incCounter, PAYLOAD_DELETED } from './metrics.js';

export const PAYLOAD_ACK_MAX_BATCH = 500;

export const PAYLOAD_ACK_MAX_BATCHES = 4;

export const PAYLOAD_ACK_KEY_TTL_SECONDS = 14 * 24 * 60 * 60;

export function payloadAckKey(conversationId: string): string {
  return `conv:${conversationId}:ack`;
}

const ACK_MAX_LUA = `
local current = redis.call('HGET', KEYS[1], ARGV[1])
if (not current) or (tonumber(ARGV[2]) > tonumber(current)) then
  redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
  redis.call('EXPIRE', KEYS[1], ARGV[3])
  return tonumber(ARGV[2])
end
redis.call('EXPIRE', KEYS[1], ARGV[3])
return tonumber(current)
`;

export interface PayloadAckRedisClient {
  eval(
    script: string,
    options: { keys: string[]; arguments: string[] },
  ): Promise<unknown>;
  hGetAll(key: string): Promise<Record<string, string>>;
}

export interface PayloadAckDb {
  conversationSeq(conversationId: string): Promise<number | null>;
  listReaderTags(conversationId: string): Promise<string[]>;
  deletePayloadsBelow(conversationId: string, floor: number, limit: number): Promise<number>;
}

export interface PayloadAckResult {
  clamped: number;
  floor: number | null;
  deleted: number;
}

export function computeAckFloor(
  readerTags: readonly string[],
  acks: Readonly<Record<string, number>>,
  messageSeq: number,
): number | null {
  if (readerTags.length === 0) return null;
  let lowest = Number.POSITIVE_INFINITY;
  for (const tag of new Set(readerTags)) {
    const acked = acks[tag];
    if (typeof acked !== 'number' || !Number.isFinite(acked)) return null;
    if (acked < lowest) lowest = acked;
  }
  if (!Number.isFinite(lowest)) return null;
  const bounded = Math.min(Math.floor(lowest), Math.max(0, Math.floor(messageSeq)));
  return bounded > 0 ? bounded : null;
}

function parseAcks(raw: Record<string, string> | null | undefined): Record<string, number> {
  const acks: Record<string, number> = {};
  for (const [tag, value] of Object.entries(raw ?? {})) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) acks[tag] = parsed;
  }
  return acks;
}

export async function recordPayloadAck(
  redis: PayloadAckRedisClient,
  conversationId: string,
  readerTag: string,
  ackedSeq: number,
): Promise<void> {
  await redis.eval(ACK_MAX_LUA, {
    keys: [payloadAckKey(conversationId)],
    arguments: [readerTag, String(ackedSeq), String(PAYLOAD_ACK_KEY_TTL_SECONDS)],
  });
}

export async function ackPayloads(
  redis: PayloadAckRedisClient,
  db: PayloadAckDb,
  opts: { conversationId: string; readerTag: string; ackedSeq: number },
): Promise<PayloadAckResult> {
  const { conversationId, readerTag } = opts;
  const messageSeq = await db.conversationSeq(conversationId);
  if (messageSeq === null) {
    return { clamped: 0, floor: null, deleted: 0 };
  }
  const clamped = Math.min(
    Math.max(0, Math.floor(opts.ackedSeq)),
    Math.max(0, Math.floor(messageSeq)),
  );

  let acks: Record<string, number>;
  try {
    await recordPayloadAck(redis, conversationId, readerTag, clamped);
    acks = parseAcks(await redis.hGetAll(payloadAckKey(conversationId)));
  } catch {
    // Redis down: never erase content without a recorded ack.
    return { clamped, floor: null, deleted: 0 };
  }
  acks[readerTag] = Math.max(acks[readerTag] ?? 0, clamped);

  const readers = await db.listReaderTags(conversationId);
  const floor = computeAckFloor(readers, acks, messageSeq);
  if (floor === null) return { clamped, floor: null, deleted: 0 };

  let deleted = 0;
  for (let batch = 0; batch < PAYLOAD_ACK_MAX_BATCHES; batch += 1) {
    const removed = await db.deletePayloadsBelow(conversationId, floor, PAYLOAD_ACK_MAX_BATCH);
    deleted += removed;
    if (removed < PAYLOAD_ACK_MAX_BATCH) break;
  }
  if (deleted > 0) incCounter(PAYLOAD_DELETED, { reason: 'ack' }, deleted);
  return { clamped, floor, deleted };
}

interface PayloadAckTx {
  $queryRaw<T>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>;
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>;
}

interface PayloadAckPrisma {
  conversation: {
    findUnique(args: {
      where: { id: string };
      select: { messageSeq: true };
    }): Promise<{ messageSeq: number } | null>;
  };
  userHiddenConversation: {
    findMany(args: {
      where: Record<string, unknown>;
      select: { readerTag: true };
    }): Promise<Array<{ readerTag: string | null }>>;
  };
  $transaction<T>(fn: (tx: PayloadAckTx) => Promise<T>): Promise<T>;
}

export function prismaPayloadAckDb(prisma: unknown): PayloadAckDb {
  const db = prisma as PayloadAckPrisma;
  return {
    async conversationSeq(conversationId) {
      const row = await db.conversation.findUnique({
        where: { id: conversationId },
        select: { messageSeq: true },
      });
      return row ? Number(row.messageSeq) : null;
    },

    async listReaderTags(conversationId) {
      // Rows past the grace window are excluded; cleanup deletes exactly those.
      const rows = await db.userHiddenConversation.findMany({
        where: {
          conversationId,
          expiresAt: { gt: new Date(Date.now() - MEMBERSHIP_ROW_GRACE_MS) },
        },
        select: { readerTag: true },
      });
      return rows
        .map((row) => row.readerTag)
        .filter((tag): tag is string => typeof tag === 'string' && tag.length > 0);
    },

    async deletePayloadsBelow(conversationId, floor, limit) {
      return db.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<Array<{ locked: boolean }>>`
          SELECT pg_try_advisory_xact_lock(hashtext(${conversationId})) AS locked
        `;
        if (locked[0]?.locked !== true) return 0;
        return tx.$executeRaw`
          UPDATE "Message" SET "content" = NULL
          WHERE "ctid" IN (
            SELECT "ctid" FROM "Message"
            WHERE "conversationId" = ${conversationId}
              AND "seq" <= ${floor}
              AND "content" IS NOT NULL
            LIMIT ${limit}
          )
        `;
      });
    },
  };
}
