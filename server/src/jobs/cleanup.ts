// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
import { MEMBERSHIP_ROW_GRACE_MS } from '../utils/groupTokens.js';

/** Step name; used for reporting (no identity of any kind). */
export type CleanupStep =
  | 'refresh_token'
  | 'session_key'
  | 'account'
  | 'subscription'
  | 'story'
  | 'group_mailbox'
  | 'report'
  | 'deleted_account'
  | 'push_subscription'
  | 'membership'
  | 'upload_expiry';

export interface CleanupCounts {
  refreshTokens: number;
  sessionKeys: number;
  accounts: number;
  subscriptions: number;
  stories: number;
  mailboxItems: number;
  reports: number;
  deletedAccounts: number;
  pushSubscriptions: number;
  memberships: number;
  uploadedObjects: number;
}

export interface CleanupReport extends CleanupCounts {
  errors: string[];
}

export const STALE_SESSION_KEY_MS = 30 * 24 * 60 * 60 * 1000;

export const UNVERIFIED_PUSH_SUBSCRIPTION_TTL_MS = 24 * 60 * 60 * 1000;

const MAX_EXPIRED_OBJECTS_PER_RUN = 1000;

export const REVOKED_REFRESH_TOKEN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface CleanupDb {
  refreshToken: {
    deleteMany(args?: unknown): Promise<{ count: number }>;
  };
  sessionKey: {
    deleteMany(args?: unknown): Promise<{ count: number }>;
  };
  user: {
    findMany(args?: unknown): Promise<Array<{ id: string; lastActiveDay: Date; autoDestructDays: number | null }>>;
    updateMany(args?: unknown): Promise<{ count: number }>;
    deleteMany(args?: unknown): Promise<{ count: number }>;
  };
  story: {
    findMany(args?: unknown): Promise<Array<{ mediaObjectKey: string | null }>>;
    deleteMany(args?: unknown): Promise<{ count: number }>;
  };
  groupMailboxItem: {
    deleteMany(args?: unknown): Promise<{ count: number }>;
  };
  report: {
    deleteMany(args?: unknown): Promise<{ count: number }>;
  };
  deletedAccount: {
    deleteMany(args?: unknown): Promise<{ count: number }>;
  };
  pushSubscription: {
    deleteMany(args?: unknown): Promise<{ count: number }>;
  };
  userHiddenConversation: {
    deleteMany(args?: unknown): Promise<{ count: number }>;
  };
  uploadedObject: {
    findMany(args?: unknown): Promise<Array<{ objectKey: string }>>;
    deleteMany(args?: unknown): Promise<{ count: number }>;
  };
}

export interface CleanupOptions {
  now?: Date;
  purgeUser?: (userId: string) => Promise<void>;
  purgeObjects?: (userId: string) => Promise<unknown>;
  deleteObjects?: (keys: string[]) => Promise<unknown>;
  log?: (message: string) => void;
}

export function isDeadManSwitchDue(
  user: { lastActiveDay: Date; autoDestructDays: number | null },
  now: Date
): boolean {
  if (!user.autoDestructDays) return false;
  const deadline = new Date(user.lastActiveDay);
  deadline.setDate(deadline.getDate() + user.autoDestructDays);
  return now > deadline;
}

export async function runCleanup(db: CleanupDb, options: CleanupOptions = {}): Promise<CleanupReport> {
  const now = options.now ?? new Date();
  const purgeUser = options.purgeUser ?? (async () => {});
  const log = options.log ?? (() => {});

  const report: CleanupReport = {
    refreshTokens: 0,
    sessionKeys: 0,
    accounts: 0,
    subscriptions: 0,
    stories: 0,
    mailboxItems: 0,
    reports: 0,
    deletedAccounts: 0,
    pushSubscriptions: 0,
    memberships: 0,
    uploadedObjects: 0,
    errors: [],
  };

  const step = async <T>(name: CleanupStep, run: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await run();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      report.errors.push(`${name}: ${message}`);
      log(`[Cleanup] langkah ${name} gagal: ${message}`);
      return undefined;
    }
  };

  await step('refresh_token', async () => {
    const revokedBefore = new Date(now.getTime() - REVOKED_REFRESH_TOKEN_RETENTION_MS);
    const deleted = await db.refreshToken.deleteMany({
      where: {
        OR: [
          { expiresAt: { lte: now } },
          { revokedAt: { not: null, lt: revokedBefore } },
        ],
      },
    });
    report.refreshTokens = deleted.count;
    if (deleted.count > 0) log(`[Cleanup] ${deleted.count} refresh token kadaluarsa/revoked dihapus.`);
  });

  await step('session_key', async () => {
    const staleBefore = new Date(now.getTime() - STALE_SESSION_KEY_MS);
    const deleted = await db.sessionKey.deleteMany({
      where: {
        OR: [
          { expiresAt: { not: null, lte: now } },
          { createdAt: { lte: staleBefore } },
        ],
      },
    });
    report.sessionKeys = deleted.count;
    if (deleted.count > 0) log(`[Cleanup] ${deleted.count} session key kadaluarsa/basi dihapus.`);
  });

  await step('account', async () => {
    const candidates = await db.user.findMany({
      where: { autoDestructDays: { not: null } },
      select: { id: true, lastActiveDay: true, autoDestructDays: true },
    });
    for (const user of candidates) {
      if (!isDeadManSwitchDue(user, now)) continue;
      try {
        await db.user.updateMany({
          where: { id: user.id },
          data: { deletionStartedAt: now },
        });
        
        if (options.purgeObjects) await options.purgeObjects(user.id);
        await purgeUser(user.id);
        await db.user.deleteMany({ where: { id: user.id } });
        report.accounts += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        report.errors.push(`account: ${message}`);
        log(`[Cleanup] gagal menghancurkan akun dorman: ${message}`);
      }
    }
    if (report.accounts > 0) log(`[Cleanup] ${report.accounts} akun dorman dihancurkan.`);
  });
  await step('subscription', async () => {
    const downgraded = await db.user.updateMany({
      where: { subscriptionTier: 'SUBSCRIBER', subscriptionExpiresAt: { lt: now } },
      data: { subscriptionTier: 'FREE', subscriptionExpiresAt: null },
    });
    report.subscriptions = downgraded.count;
    if (downgraded.count > 0) log(`[Cleanup] ${downgraded.count} langganan jatuh tempo → FREE.`);
  });
  await step('group_mailbox', async () => {
    const deleted = await db.groupMailboxItem.deleteMany({ where: { expiresAt: { lte: now } } });
    report.mailboxItems = deleted.count;
    if (deleted.count > 0) log(`[Cleanup] ${deleted.count} item mailbox grup kadaluarsa dihapus.`);
  });
  await step('report', async () => {
    const deleted = await db.report.deleteMany({ where: { expiresAt: { lte: now } } });
    report.reports = deleted.count;
    if (deleted.count > 0) log(`[Cleanup] ${deleted.count} laporan kadaluarsa dihapus.`);
  });
  await step('deleted_account', async () => {
    const deleted = await db.deletedAccount.deleteMany({ where: { expiresAt: { lte: now } } });
    report.deletedAccounts = deleted.count;
    if (deleted.count > 0) log(`[Cleanup] ${deleted.count} reservasi username kadaluarsa dihapus.`);
  });
  await step('push_subscription', async () => {
    const staleBefore = new Date(now.getTime() - UNVERIFIED_PUSH_SUBSCRIPTION_TTL_MS);
    const deleted = await db.pushSubscription.deleteMany({
      where: { verifiedAt: null, createdAt: { lte: staleBefore } },
    });
    report.pushSubscriptions = deleted.count;
    if (deleted.count > 0) log(`[Cleanup] ${deleted.count} unverified push subscription removed.`);
  });
  await step('membership', async () => {
    const expiredBefore = new Date(now.getTime() - MEMBERSHIP_ROW_GRACE_MS);
    const deleted = await db.userHiddenConversation.deleteMany({
      where: { expiresAt: { lte: expiredBefore } },
    });
    report.memberships = deleted.count;
    if (deleted.count > 0) log(`[Cleanup] ${deleted.count} expired membership rows removed.`);
  });

  await step('story', async () => {
    if (options.deleteObjects) {
      const expired = await db.story.findMany({
        where: { expiresAt: { lte: now } },
        select: { mediaObjectKey: true },
      });
      const keys = expired
        .map((row) => row.mediaObjectKey)
        .filter((key): key is string => typeof key === 'string' && key.length > 0);
      if (keys.length > 0) await options.deleteObjects(keys);
    }
    const deleted = await db.story.deleteMany({ where: { expiresAt: { lte: now } } });
    report.stories = deleted.count;
    if (deleted.count > 0) log(`[Cleanup] ${deleted.count} story kadaluarsa dihapus.`);
  });

  await step('upload_expiry', async () => {
    const expired = await db.uploadedObject.findMany({
      where: { deleteAt: { not: null, lte: now } },
      select: { objectKey: true },
      take: MAX_EXPIRED_OBJECTS_PER_RUN,
    });
    const keys = expired
      .map((row) => row.objectKey)
      .filter((key): key is string => typeof key === 'string' && key.length > 0);
    if (keys.length === 0) return;
    if (!options.deleteObjects) {
      throw new Error('object deleter tidak tersedia; baris ledger dipertahankan');
    }
    await options.deleteObjects(keys);
    await db.uploadedObject.deleteMany({ where: { objectKey: { in: keys } } });
    report.uploadedObjects = keys.length;
    log(`[Cleanup] ${keys.length} objek R2 kedaluwarsa dihapus.`);
  });

  return report;
}
