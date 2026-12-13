// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import cron from 'node-cron';
import { prisma } from '../lib/prisma.js';
import { emitEventToUsers } from '../network/redisBridge.js';
import { resolveRoutingUser } from '../utils/routingIdentity.js';
import { runWithJobLock } from '../utils/jobLock.js';
import {
  incCounter,
  setGauge,
  PAYLOAD_DELETED,
  PAYLOAD_OLDEST_CIPHERTEXT_SECONDS,
} from '../utils/metrics.js';

export const SWEEP_BATCH_SIZE = 500;

export const MAX_SWEEP_BATCHES_PER_RUN = 20;

export interface SweeperDb {
  message: {
    findMany(args: unknown): Promise<Array<{ id: string; conversationId: string; content?: Uint8Array | null }>>;
    deleteMany(args: unknown): Promise<{ count: number }>;
    findFirst(args: unknown): Promise<{ createdAt: Date } | null>;
  };
  userHiddenConversation: {
    findMany(args: unknown): Promise<Array<{ userId: string | null; conversationId: string }>>;
  };
  receiptBatch: {
    deleteMany(args: unknown): Promise<{ count: number }>;
  };
}

export interface SweepDeps {
  db: SweeperDb;
  resolveUser: (stored: string | null) => Promise<string | null>;
  notify: (userIds: string[], event: string, data: unknown) => Promise<void>;
  log?: (message: string) => void;
}

/**
 * Delete ONE page of expired messages: notify, then remove the rows.
 *
 * Order: oldest `expiresAt` first (NULL rows are the ones past the 14-day cap,
 * so they lead instead of starving behind a long queue). Notifications are sent
 * before `deleteMany` — if the process dies after the delete, clients would
 * never learn the message is gone.
 *
 * @returns number of rows deleted in this page.
 */
export async function sweepExpiredBatch (
  deps: SweepDeps,
  now: Date,
  fourteenDaysAgo: Date,
): Promise<number> {
  const log = deps.log ?? ((message: string) => console.log(message));

  const expiredReceipts = await deps.db.receiptBatch.deleteMany({ where: { expiresAt: { lte: now } } })
    .catch(() => ({ count: 0 }));
  if (expiredReceipts.count > 0) log(`🧾 Deleted ${expiredReceipts.count} expired receipt batches.`);

  const expiredMessages = await deps.db.message.findMany({
    where: {
      OR: [
        { expiresAt: { not: null, lte: now } },
        { createdAt: { lte: fourteenDaysAgo } }
      ]
    },
    select: { id: true, conversationId: true, content: true },
    orderBy: { expiresAt: { sort: 'asc', nulls: 'first' } },
    take: SWEEP_BATCH_SIZE
  });

  if (expiredMessages.length === 0) return 0;

  log(`📡 Notifying clients and deleting ${expiredMessages.length} expired messages...`);

  const deletedByConversation = new Map<string, string[]>();
  for (const m of expiredMessages) {
    const arr = deletedByConversation.get(m.conversationId) ?? [];
    arr.push(m.id);
    deletedByConversation.set(m.conversationId, arr);
  }

  const affectedConversationIds = Array.from(deletedByConversation.keys());
  const memberships = await deps.db.userHiddenConversation.findMany({
    where: { conversationId: { in: affectedConversationIds } },
    select: { userId: true, conversationId: true }
  });

  const storedIds = Array.from(new Set(
    memberships
      .map((membership) => membership.userId)
      .filter((stored): stored is string => typeof stored === 'string'),
  ));
  const resolvedUsers = new Map<string, string | null>();
  await Promise.all(storedIds.map(async (stored) => {
    resolvedUsers.set(stored, await deps.resolveUser(stored));
  }));

  const recipientsByConversation = new Map<string, Set<string>>();
  for (const membership of memberships) {
    if (typeof membership.userId !== 'string') continue;
    const routingUser = resolvedUsers.get(membership.userId);
    if (!routingUser) continue;
    const set = recipientsByConversation.get(membership.conversationId) ?? new Set<string>();
    set.add(routingUser);
    recipientsByConversation.set(membership.conversationId, set);
  }

  for (const [conversationId, messageIds] of deletedByConversation.entries()) {
    const recipientIds = Array.from(recipientsByConversation.get(conversationId) ?? []);
    if (recipientIds.length === 0) continue;
    try {
      await deps.notify(recipientIds, 'message:deleted_batch', { messageIds, conversationId });
    } catch (error) {
      log(
        '[Sweeper] failed to notify clients about expired messages (deleting anyway): ' +
        (error instanceof Error ? error.message : String(error))
      );
    }
  }

  const messageIds = expiredMessages.map((m) => m.id);
  await deps.db.message.deleteMany({ where: { id: { in: messageIds } } });
  const withCiphertext = expiredMessages.filter((m) => m.content != null).length;
  incCounter(PAYLOAD_DELETED, { reason: 'ttl' }, withCiphertext);

  log(`Permanently deleted ${messageIds.length} messages.`);
  return expiredMessages.length;
}

/**
 * [docs/44 M] Age of the oldest ciphertext the server still stores. One indexed
 * query per sweep; a floor that stops moving shows up here long before a dump.
 */
export async function recordOldestCiphertextAge(
  db: SweeperDb,
  now: Date,
): Promise<number | null> {
  const oldest = await db.message.findFirst({
    where: { content: { not: null } },
    orderBy: { createdAt: 'asc' },
    select: { createdAt: true },
  }).catch(() => null);
  if (!oldest?.createdAt) return null;
  const age = Math.max(0, Math.round((now.getTime() - new Date(oldest.createdAt).getTime()) / 1000));
  setGauge(PAYLOAD_OLDEST_CIPHERTEXT_SECONDS, age);
  return age;
}

export const startMessageSweeper = () => {
  console.log('🧹 Message Sweeper started...');

  const deps: SweepDeps = {
    db: prisma as unknown as SweeperDb,
    resolveUser: (stored) => resolveRoutingUser(stored),
    notify: (userIds, event, data) => emitEventToUsers(userIds, event, data),
  };

  cron.schedule('* * * * *', () => runWithJobLock('message-sweeper', 600, async () => {
    try {
      const now = new Date();
      const fourteenDaysAgo = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
      await recordOldestCiphertextAge(deps.db, now);

      let total = 0;
      for (let batch = 0; batch < MAX_SWEEP_BATCHES_PER_RUN; batch++) {
        const deleted = await sweepExpiredBatch(deps, now, fourteenDaysAgo);
        total += deleted;
        if (deleted < SWEEP_BATCH_SIZE) return;
        if (batch === MAX_SWEEP_BATCHES_PER_RUN - 1) {
          console.warn(
            `⚠️ Message Sweeper reached the ${MAX_SWEEP_BATCHES_PER_RUN}-page cap ` +
            `(${total} messages); the rest continues on the next run.`
          );
        }
      }
    } catch (error) {
      console.error('❌ Message Sweeper Error:', error);
    }
  }), { noOverlap: true });
};
