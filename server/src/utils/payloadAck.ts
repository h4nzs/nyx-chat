// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 M] Deliver-then-delete payloads.
 *
 * The message row and its `seq` stay; the ciphertext does not. A payload is
 * erased once EVERY member of the conversation has acknowledged a sequence
 * number at or above it, so the server keeps a timeline of pointers instead of
 * a 14-day history of ciphertext.
 *
 *   conv:{conversationId}:ack   HASH readerTag -> highest acknowledged seq
 *
 * The member set is read from `UserHiddenConversation.readerTag` (the same
 * peppered tag the receipts use), not from a second Redis key: the DB is the
 * only place that cannot drift when someone joins or is removed.
 *
 * A row whose member token expired still counts inside
 * `MEMBERSHIP_ROW_GRACE_MS`: that member cannot fetch right now, but an unacked
 * payload must survive until they re-enroll. Rows past the grace window are
 * excluded here AND removed by `jobs/cleanup.ts`, so a member who never comes
 * back cannot hold the floor down for ever. A Redis loss degrades to today's
 * behaviour — the floor never advances, and the 14-day sweeper keeps removing
 * whole rows.
 *
 * Fail-closed: no recorded ack, no reader tag, or a Redis failure means no
 * deletion. Content is never erased on a guess.
 */

import { MEMBERSHIP_ROW_GRACE_MS } from './groupTokens.js';
import { incCounter, PAYLOAD_DELETED } from './metrics.js';

/** Rows erased per UPDATE. Keeps one ack from holding a long table lock. */
export const PAYLOAD_ACK_MAX_BATCH = 500;

/** UPDATE batches per ack request; the rest drains on the next ack. */
export const PAYLOAD_ACK_MAX_BATCHES = 4;

/** The ack hash lives as long as the longest message retention. */
export const PAYLOAD_ACK_KEY_TTL_SECONDS = 14 * 24 * 60 * 60;

export function payloadAckKey(conversationId: string): string {
  return `conv:${conversationId}:ack`;
}

/**
 * Monotonic write: a lower value never replaces a higher one, and the key is
 * (re)armed with a TTL in the same round trip.
 */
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

/** The Redis surface used here, so a minimal fake fits without casting. */
export interface PayloadAckRedisClient {
  eval(
    script: string,
    options: { keys: string[]; arguments: string[] },
  ): Promise<unknown>;
  hGetAll(key: string): Promise<Record<string, string>>;
}

/** The storage surface used here, so the policy is testable without Postgres. */
export interface PayloadAckDb {
  /** `Conversation.messageSeq`, or `null` when the conversation is gone. */
  conversationSeq(conversationId: string): Promise<number | null>;
  /** Every live membership tag of the conversation (sender included). */
  listReaderTags(conversationId: string): Promise<string[]>;
  /** Erase `content` for rows at or below `floor`; returns rows changed. */
  deletePayloadsBelow(conversationId: string, floor: number, limit: number): Promise<number>;
}

export interface PayloadAckResult {
  /** Acknowledged value after clamping to the conversation's `messageSeq`. */
  clamped: number;
  /** Highest seq every member confirmed, or `null` while one is missing. */
  floor: number | null;
  /** Ciphertext rows erased by this request. */
  deleted: number;
}

/**
 * The highest seq that every member has acknowledged.
 *
 * @returns `null` when any member has no ack yet (a joiner, an evicted key) or
 *          when the floor would be 0 — the caller then deletes nothing.
 */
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

/** Record one member's ack. Throws when Redis is unavailable. */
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

/**
 * Apply one ack: store it, recompute the floor, erase what every member has.
 *
 * A Redis failure returns no floor and deletes nothing (the ack was never
 * recorded). A storage failure propagates, so the client can retry.
 */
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
  // This request is the newest word from this member, even if another writer
  // raced the read above.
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

/** Prisma transaction slice used by the delete below. */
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

/**
 * Prisma-backed store. The delete runs in one transaction guarded by an
 * advisory lock on the conversation, so two members acking at the same moment
 * cannot stampede the same rows.
 */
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
      // Every live membership row counts, including one whose token expired a
      // few days ago: that member cannot fetch right now, but an unacked payload
      // must survive until they re-enroll. Only rows past the grace window are
      // excluded — `jobs/cleanup.ts` deletes exactly those, so the floor cannot
      // stay `null` for ever because one member never came back.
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
