// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * Test perilaku `jobs/cleanup.ts` — kebijakan pembersihan tanpa Postgres/Redis.
 *
 * Yang dijaga di sini bukan "fungsi dipanggil", melainkan **keputusan**:
 * ambang waktu yang dikirim ke Prisma, akun mana yang dihancurkan, apa yang
 * terjadi bila satu tabel gagal (langkah lain tetap jalan), dan bahwa laporan
 * tidak memuat identitas akun.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isDeadManSwitchDue,
  runCleanup,
  REVOKED_REFRESH_TOKEN_RETENTION_MS,
  STALE_SESSION_KEY_MS,
  UNVERIFIED_PUSH_SUBSCRIPTION_TTL_MS,
  type CleanupDb,
} from '../src/jobs/cleanup.js';
import { MEMBERSHIP_ROW_GRACE_MS } from '../src/utils/groupTokens.js';

type Where = Record<string, unknown>;

interface Recorder {
  refreshTokenWhere?: Where;
  sessionKeyWhere?: Where;
  subscriptionWhere?: Where;
  storyWhere?: Where;
  storyFindWhere?: Where;
  mailboxWhere?: Where;
  reportWhere?: Where;
  deletedAccountWhere?: Where;
  pushSubscriptionWhere?: Where;
  membershipWhere?: Where;
  ledgerFindWhere?: Where;
  ledgerWhere?: Where;
  userFindWhere?: Where;
  markedUserIds: string[];
  deletedUserIds: string[];
  purgeCalls: string[];
}

interface FakeOptions {
  refreshTokens?: number;
  sessionKeys?: number;
  users?: Array<{ id: string; lastActiveDay: Date; autoDestructDays: number | null }>;
  subscriptions?: number;
  stories?: number;
  storyMedia?: Array<{ mediaObjectKey: string | null }>;
  mailboxItems?: number;
  reports?: number;
  deletedAccounts?: number;
  pushSubscriptions?: number;
  memberships?: number;
  expiredObjectKeys?: string[];
  purgeFailsFor?: string[];
  failStep?: 'refresh_token' | 'session_key' | 'subscription' | 'story' | 'group_mailbox';
}

function makeDb(options: FakeOptions = {}): { db: CleanupDb; rec: Recorder } {
  const rec: Recorder = { markedUserIds: [], deletedUserIds: [], purgeCalls: [] };

  const db: CleanupDb = {
    refreshToken: {
      async deleteMany(args) {
        if (options.failStep === 'refresh_token') throw new Error('refresh token table tidak ada');
        rec.refreshTokenWhere = args.where as Where;
        return { count: options.refreshTokens ?? 0 };
      },
    },
    sessionKey: {
      async deleteMany(args) {
        if (options.failStep === 'session_key') throw new Error('session key table tidak ada');
        rec.sessionKeyWhere = args.where as Where;
        return { count: options.sessionKeys ?? 0 };
      },
    },
    user: {
      async findMany(args) {
        rec.userFindWhere = args.where as Where;
        return options.users ?? [];
      },
      async updateMany(args) {
        if (options.failStep === 'subscription') throw new Error('user table tidak ada');
        const data = args.data as { deletionStartedAt?: Date };
        if (data?.deletionStartedAt) {
          rec.markedUserIds.push((args.where as { id: string }).id);
          return { count: 1 };
        }
        rec.subscriptionWhere = args.where as Where;
        return { count: options.subscriptions ?? 0 };
      },
      async deleteMany(args) {
        const where = args.where as { id: string };
        rec.deletedUserIds.push(where.id);
        return { count: 1 };
      },
    },
    groupMailboxItem: {
      async deleteMany(args) {
        if (options.failStep === 'group_mailbox') throw new Error('mailbox table tidak ada');
        rec.mailboxWhere = args.where as Where;
        return { count: options.mailboxItems ?? 0 };
      },
    },
    report: {
      async deleteMany(args) {
        rec.reportWhere = args.where as Where;
        return { count: options.reports ?? 0 };
      },
    },
    deletedAccount: {
      async deleteMany(args) {
        rec.deletedAccountWhere = args.where as Where;
        return { count: options.deletedAccounts ?? 0 };
      },
    },
    pushSubscription: {
      async deleteMany(args) {
        rec.pushSubscriptionWhere = args.where as Where;
        return { count: options.pushSubscriptions ?? 0 };
      },
    },
    userHiddenConversation: {
      async deleteMany(args) {
        rec.membershipWhere = args.where as Where;
        return { count: options.memberships ?? 0 };
      },
    },
    uploadedObject: {
      async findMany(args) {
        rec.ledgerFindWhere = args.where as Where;
        return (options.expiredObjectKeys ?? []).map((objectKey) => ({ objectKey }));
      },
      async deleteMany(args) {
        rec.ledgerWhere = args.where as Where;
        const keys = (args.where as { objectKey?: { in?: string[] } }).objectKey?.in ?? [];
        return { count: keys.length };
      },
    },
    story: {
      async findMany(args) {
        if (options.failStep === 'story') throw new Error('story table tidak ada');
        rec.storyFindWhere = args.where as Where;
        return options.storyMedia ?? [];
      },
      async deleteMany(args) {
        if (options.failStep === 'story') throw new Error('story table tidak ada');
        rec.storyWhere = args.where as Where;
        return { count: options.stories ?? 0 };
      },
    },
  };

  return { db, rec };
}

const NOW = new Date('2026-10-14T00:00:00.000Z');

test('runCleanup: refresh token kedaluwarsa dihapus; revoked hanya setelah masa retensi', async () => {
  const { db, rec } = makeDb({ refreshTokens: 3 });
  const report = await runCleanup(db, { now: NOW });

  assert.equal(report.refreshTokens, 3);
  // [BUGFIX 2026-10-18] Revoked yang masih segar DIPERTAHANKAN: rantai
  // `replacedById` dibutuhkan untuk membedakan retry benign dari replay token.
  assert.deepEqual(rec.refreshTokenWhere, {
    OR: [
      { expiresAt: { lte: NOW } },
      { revokedAt: { not: null, lt: new Date(NOW.getTime() - REVOKED_REFRESH_TOKEN_RETENTION_MS) } },
    ],
  });
  assert.equal(REVOKED_REFRESH_TOKEN_RETENTION_MS, 7 * 24 * 60 * 60 * 1000);
  assert.deepEqual(report.errors, []);
});

test('runCleanup: session key pakai ambang eksplisit + basi 30 hari dari `now`', async () => {
  const { db, rec } = makeDb({ sessionKeys: 5 });
  const report = await runCleanup(db, { now: NOW });

  assert.equal(report.sessionKeys, 5);
  assert.deepEqual(rec.sessionKeyWhere, {
    OR: [
      { expiresAt: { not: null, lte: NOW } },
      { createdAt: { lte: new Date(NOW.getTime() - STALE_SESSION_KEY_MS) } },
    ],
  });
  assert.equal(STALE_SESSION_KEY_MS, 30 * 24 * 60 * 60 * 1000);
});

test('runCleanup: langganan jatuh tempo diturunkan ke FREE, bukan dihapus', async () => {
  const { db, rec } = makeDb({ subscriptions: 2 });
  const report = await runCleanup(db, { now: NOW });

  assert.equal(report.subscriptions, 2);
  assert.deepEqual(rec.subscriptionWhere, {
    subscriptionTier: 'SUBSCRIBER',
    subscriptionExpiresAt: { lt: NOW },
  });
});

test('runCleanup: reservasi username lewat retensi dihapus', async () => {
  const { db, rec } = makeDb({ deletedAccounts: 2 });
  const report = await runCleanup(db, { now: NOW });

  assert.equal(report.deletedAccounts, 2);
  assert.deepEqual(rec.deletedAccountWhere, { expiresAt: { lte: NOW } });
});

test('runCleanup: laporan lewat retensi dihapus, bukan disimpan abadi', async () => {
  const { db, rec } = makeDb({ reports: 3 });
  const report = await runCleanup(db, { now: NOW });

  assert.equal(report.reports, 3);
  assert.deepEqual(rec.reportWhere, { expiresAt: { lte: NOW } });
});

test('runCleanup: unverified push subscriptions expire after 24 hours', async () => {
  const { db, rec } = makeDb({ pushSubscriptions: 2 });
  const report = await runCleanup(db, { now: NOW });

  assert.equal(report.pushSubscriptions, 2);
  assert.equal(UNVERIFIED_PUSH_SUBSCRIPTION_TTL_MS, 24 * 60 * 60 * 1000);
  // Verified rows are never touched, and an unverified row newer than the window
  // stays so its owner can still answer the challenge.
  assert.deepEqual(rec.pushSubscriptionWhere, {
    verifiedAt: null,
    createdAt: { lte: new Date(NOW.getTime() - UNVERIFIED_PUSH_SUBSCRIPTION_TTL_MS) },
  });
});

test('runCleanup: membership rows past the grace window are removed', async () => {
  const { db, rec } = makeDb({ memberships: 2 });
  const report = await runCleanup(db, { now: NOW });

  assert.equal(report.memberships, 2);
  assert.equal(MEMBERSHIP_ROW_GRACE_MS, 30 * 24 * 60 * 60 * 1000);
  // Inside the window the row still counts as a reader (`utils/payloadAck.ts`),
  // so an undelivered payload survives until the member re-enrolls. Only rows
  // older than the window are deleted — the same threshold the reader set uses.
  assert.deepEqual(rec.membershipWhere, {
    expiresAt: { lte: new Date(NOW.getTime() - MEMBERSHIP_ROW_GRACE_MS) },
  });
});

test('runCleanup: story kadaluarsa dihapus fisik', async () => {
  const { db, rec } = makeDb({ stories: 4 });
  const report = await runCleanup(db, { now: NOW });

  assert.equal(report.stories, 4);
  assert.deepEqual(rec.storyWhere, { expiresAt: { lte: NOW } });
});

test('runCleanup: story kedaluwarsa menghapus objek R2 sebelum baris DB', async () => {
  const { db, rec } = makeDb({
    stories: 2,
    storyMedia: [
      { mediaObjectKey: 'misc/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      { mediaObjectKey: null },
      { mediaObjectKey: 'misc/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
    ],
  });
  const deletedObjects: string[][] = [];
  const order: string[] = [];
  const report = await runCleanup(db, {
    now: NOW,
    deleteObjects: async (keys) => { order.push('objects'); deletedObjects.push(keys); },
  });

  assert.equal(report.stories, 2);
  assert.deepEqual(rec.storyFindWhere, { expiresAt: { lte: NOW } });
  assert.deepEqual(deletedObjects, [[
    'misc/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    'misc/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  ]], 'hanya key yang ada yang dihapus');
  assert.deepEqual(order, ['objects']);
});

test('runCleanup: tanpa media, langkah story tidak memanggil R2', async () => {
  const { db } = makeDb({ stories: 1, storyMedia: [{ mediaObjectKey: null }] });
  let called = 0;
  await runCleanup(db, { now: NOW, deleteObjects: async () => { called += 1; } });
  assert.equal(called, 0);
});

test('runCleanup: dead man switch menghapus objek R2 SEBELUM baris ter-seal', async () => {
  const due = { id: 'user-due', lastActiveDay: new Date('2026-09-01T00:00:00.000Z'), autoDestructDays: 30 };
  const { db } = makeDb({ users: [due] });
  const order: string[] = [];

  await runCleanup(db, {
    now: NOW,
    purgeObjects: async () => { order.push('objects'); },
    purgeUser: async () => { order.push('sealed-rows'); },
  });

  assert.deepEqual(order, ['objects', 'sealed-rows'],
    'ledger R2 harus dihapus dulu; kalau R2 gagal, pemetaan objek tidak hilang');
});

test('runCleanup: kegagalan R2 menahan penghapusan akun untuk retry', async () => {
  const users = [{ id: 'user-r2-fail', lastActiveDay: new Date('2026-08-01T00:00:00.000Z'), autoDestructDays: 7 }];
  const { db, rec } = makeDb({ users });
  let purged = false;
  const report = await runCleanup(db, {
    now: NOW,
    purgeObjects: async () => { throw new Error('R2 down'); },
    purgeUser: async () => { purged = true; },
  });

  assert.equal(report.accounts, 0);
  assert.equal(purged, false, 'baris ter-seal tidak dihapus sebelum objek berhasil');
  assert.deepEqual(rec.deletedUserIds, [], 'akun tidak dihapus saat media belum bersih');
  assert.match(report.errors[0]!, /^account: R2 down$/);
});

test('runCleanup: dead man switch hanya untuk akun yang lewat tenggat', async () => {
  const due = { id: 'user-due', lastActiveDay: new Date('2026-09-01T00:00:00.000Z'), autoDestructDays: 30 };
  const notDue = { id: 'user-fresh', lastActiveDay: new Date('2026-10-13T00:00:00.000Z'), autoDestructDays: 30 };
  const noSwitch = { id: 'user-keep', lastActiveDay: new Date('2020-01-01T00:00:00.000Z'), autoDestructDays: null };

  const { db, rec } = makeDb({ users: [due, notDue, noSwitch] });
  const purged: string[] = [];
  const report = await runCleanup(db, {
    now: NOW,
    purgeUser: async (id) => { purged.push(id); },
  });

  assert.equal(report.accounts, 1);
  assert.deepEqual(purged, ['user-due']);
  assert.deepEqual(rec.markedUserIds, ['user-due'], 'presign harus ditolak sejak purge dimulai');
  assert.deepEqual(rec.deletedUserIds, ['user-due']);
  // Hanya kandidat ber-`autoDestructDays` yang pernah dibaca.
  assert.deepEqual(rec.userFindWhere, { autoDestructDays: { not: null } });
});

test('runCleanup: kegagalan purge satu akun tidak menahan akun lain dan tidak membocorkan id', async () => {
  const users = [
    { id: 'user-broken', lastActiveDay: new Date('2026-08-01T00:00:00.000Z'), autoDestructDays: 7 },
    { id: 'user-ok', lastActiveDay: new Date('2026-08-01T00:00:00.000Z'), autoDestructDays: 7 },
  ];
  const { db, rec } = makeDb({ users });
  const report = await runCleanup(db, {
    now: NOW,
    purgeUser: async (id) => {
      if (id === 'user-broken') throw new Error('baris ter-seal rusak');
    },
  });

  assert.equal(report.accounts, 1);
  assert.deepEqual(rec.deletedUserIds, ['user-ok']);
  assert.equal(report.errors.length, 1);
  assert.match(report.errors[0]!, /^account: baris ter-seal rusak$/);
  // Identitas akun TIDAK masuk laporan (docs/28: laporan tidak boleh jadi jalur
  // kebocoran baru).
  assert.ok(!report.errors.join(' ').includes('user-broken'));
});

test('runCleanup: kegagalan satu langkah tidak menghentikan langkah berikutnya', async () => {
  const { db, rec } = makeDb({ refreshTokens: 1, sessionKeys: 1, stories: 1, failStep: 'refresh_token' });
  const report = await runCleanup(db, { now: NOW });

  assert.equal(report.refreshTokens, 0, 'langkah yang gagal tidak melaporkan hitungan palsu');
  assert.equal(report.sessionKeys, 1);
  assert.equal(report.stories, 1);
  assert.equal(report.errors.length, 1);
  assert.match(report.errors[0]!, /^refresh_token: /);
  assert.deepEqual(rec.deletedUserIds, []);
});

test('runCleanup: database bersih → nol, tanpa error', async () => {
  const { db } = makeDb();
  const report = await runCleanup(db, { now: NOW });

  assert.deepEqual(
    {
      refreshTokens: report.refreshTokens,
      sessionKeys: report.sessionKeys,
      accounts: report.accounts,
      subscriptions: report.subscriptions,
      stories: report.stories,
      mailboxItems: report.mailboxItems,
      reports: report.reports,
      deletedAccounts: report.deletedAccounts,
      pushSubscriptions: report.pushSubscriptions,
      memberships: report.memberships,
      uploadedObjects: report.uploadedObjects,
      errors: report.errors,
    },
    {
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
    }
  );
});

test('runCleanup: objek ber-deleteAt dihapus fisik, bukan baris permanen', async () => {
  const keys = ['attachments/expired-a', 'attachments/expired-b'];
  const { db, rec } = makeDb({ expiredObjectKeys: keys });
  const order: string[] = [];
  const deleted: string[][] = [];
  const report = await runCleanup(db, {
    now: NOW,
    deleteObjects: async (batch) => { order.push('objects'); deleted.push(batch); },
  });

  assert.equal(report.uploadedObjects, 2);
  // Hanya objek dengan expiry yang disentuh; baris tanpa deleteAt = permanen.
  assert.deepEqual(rec.ledgerFindWhere, { deleteAt: { not: null, lte: NOW } });
  assert.deepEqual(deleted, [keys]);
  assert.deepEqual(order, ['objects']);
  assert.deepEqual(rec.ledgerWhere, { objectKey: { in: keys } });
});

test('runCleanup: objek kedaluwarsa tidak dihapus bila R2 deleter tidak tersedia', async () => {
  const { db } = makeDb({ expiredObjectKeys: ['attachments/expired'] });
  const report = await runCleanup(db, { now: NOW });
  assert.equal(report.uploadedObjects, 0);
  assert.match(report.errors[0]!, /^upload_expiry: object deleter tidak tersedia/);
});

test('isDeadManSwitchDue: batas tepat di tenggat belum dihancurkan', () => {
  const user = { lastActiveDay: new Date('2026-09-14T00:00:00.000Z'), autoDestructDays: 30 };
  // 2026-09-14 + 30 hari = 2026-10-14 → `now > deadline` harus false di titik itu.
  assert.equal(isDeadManSwitchDue(user, new Date('2026-10-14T00:00:00.000Z')), false);
  assert.equal(isDeadManSwitchDue(user, new Date('2026-10-14T00:00:00.001Z')), true);
  assert.equal(isDeadManSwitchDue({ ...user, autoDestructDays: null }, new Date('2030-01-01T00:00:00.000Z')), false);
  assert.equal(isDeadManSwitchDue({ ...user, autoDestructDays: 0 }, new Date('2030-01-01T00:00:00.000Z')), false);
});
