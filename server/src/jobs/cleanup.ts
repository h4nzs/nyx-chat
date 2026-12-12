// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/10 §10.13 · docs/30 WS-G] Pemeliharaan basis data — satu implementasi,
 * dua pemanggil.
 *
 * Sebelum ini logika pembersihan hanya hidup di dalam closure cron
 * `jobs/systemSweeper.ts`, sehingga:
 *
 *   1. `POST /api/admin/cleanup` (jalur manual untuk operator) **tidak mungkin**
 *      memanggilnya — endpoint itu hanya memvalidasi `x-admin-key` lalu menjawab
 *      "Cleanup triggered" tanpa melakukan apa pun (stub);
 *   2. tidak ada satu pun test yang bisa membuktikan langkah-langkahnya, karena
 *      semuanya terikat pada `prisma` global + `cron.schedule`.
 *
 * Modul ini memisahkan **kebijakan** (apa yang dihapus, dengan ambang apa) dari
 * **pengikatan**: `CleanupDb` adalah irisan kecil dari Prisma yang benar-benar
 * dipakai, `purgeUser` disuntik (jalur produksi meneruskan
 * `purgeSealedUserRows`, test meneruskan fungsi palsu), dan `now` selalu
 * parameter. Karena itu test perilakunya berjalan tanpa Postgres/Redis.
 *
 * Perilaku yang **sengaja berbeda** dari versi closure lama: tiap langkah
 * diisolasi (`try/catch` per langkah). Dulu satu error di langkah pertama
 * membuat langkah 2–5 tidak pernah jalan — kegagalan sebuah tabel menahan
 * pembersihan tabel lain tanpa alasan teknis. Sekarang semuanya dicoba, dan
 * kegagalannya dilaporkan per langkah (`errors`) supaya terlihat di metrik,
 * log, dan respons endpoint.
 */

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
  /** RefreshToken kadaluarsa / sudah di-revoke. */
  refreshTokens: number;
  /** SessionKey kadaluarsa atau basi (> 30 hari). */
  sessionKeys: number;
  /** Akun yang dihancurkan dead-man's switch. */
  accounts: number;
  /** Langganan SUBSCRIBER yang jatuh tempo → FREE. */
  subscriptions: number;
  /** Story yang sudah kedaluwarsa. */
  stories: number;
  /** [docs/37 §37.3.2] Item mailbox grup yang lewat TTL. */
  mailboxItems: number;
  /** [docs/44 D] Laporan abuse/bug yang lewat retensi. */
  reports: number;
  /** [docs/44 E] Reservasi username yang sudah lewat 30 hari. */
  deletedAccounts: number;
  /** [docs/44 G] Push subscriptions that never answered the challenge. */
  pushSubscriptions: number;
  /** [docs/44 M] Membership rows whose member token is long dead. */
  memberships: number;
  /** Objek R2 yang retensinya sudah lewat dan berhasil dihapus. */
  uploadedObjects: number;
}

export interface CleanupReport extends CleanupCounts {
  /** Pesan kegagalan per langkah (mis. `refresh_token: ...`), tanpa identitas. */
  errors: string[];
}

/** Jendela "kunci sesi basi" — sama dengan versi lama (30 hari). */
export const STALE_SESSION_KEY_MS = 30 * 24 * 60 * 60 * 1000;

/** [docs/44 G] An unverified push subscription expires after this window. */
export const UNVERIFIED_PUSH_SUBSCRIPTION_TTL_MS = 24 * 60 * 60 * 1000;

/** Batas objek kedaluwarsa yang diproses per putaran; sisanya lanjut besok. */
const MAX_EXPIRED_OBJECTS_PER_RUN = 1000;

/**
 * [BUGFIX 2026-10-18] Token refresh yang sudah di-revoke DIPERTAHANKAN selama
 * jendela ini, bukan dihapus begitu saja.
 *
 * Rantai `replacedById` adalah satu-satunya bukti untuk membedakan
 * "klien mengulang karena respons rotasi hilang" dari "token lama diputar
 * ulang". Dulu cleanup menghapus SEMUA baris revoked setiap hari, sehingga:
 *   - retry benign berubah menjadi `Refresh token not found` → klien logout
 *     tanpa alasan (dan tanpa bisa dilacak);
 *   - replay token lama tidak lagi bisa dideteksi (baris hilang).
 * Retensi 7 hari cukup menutup umur sesi praktis, sementara tabel tetap
 * terkendali (satu sesi aktif ≈ 96 rotasi/hari).
 */
export const REVOKED_REFRESH_TOKEN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Irisan Prisma yang dipakai modul ini.
 *
 * Tipenya sengaja **permissif** (`args?: unknown`): Prisma 7 mengetik argumen
 * `deleteMany`/`findMany` sebagai generic `SelectSubset<…>` yang tidak bisa
 * dijadikan supertipe dari tipe argumen spesifik (parameter kontravarian), jadi
 * kontrak yang longgar adalah satu-satunya bentuk yang menerima Prisma nyata
 * **dan** fake di test tanpa `as` di sisi pemanggil. Yang tetap ketat: bentuk
 * nilai kembalian (`{ count }`) dan kolom yang boleh dibaca pada `findMany`.
 */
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
    // [AUDIT media purge] Key media dibaca SEBELUM baris dihapus supaya blob
    // R2 milik story kedaluwarsa ikut hilang, bukan hanya baris DB-nya.
    findMany(args?: unknown): Promise<Array<{ mediaObjectKey: string | null }>>;
    deleteMany(args?: unknown): Promise<{ count: number }>;
  };
  // [docs/37 §37.3.2] Mailbox grup: item lewat TTL dihapus job harian.
  groupMailboxItem: {
    deleteMany(args?: unknown): Promise<{ count: number }>;
  };
  // [docs/44 D] Laporan punya TTL sendiri; detail ter-seal tidak boleh abadi.
  report: {
    deleteMany(args?: unknown): Promise<{ count: number }>;
  };
  // [docs/44 E] Tombstone username setelah masa reservasi berakhir.
  deletedAccount: {
    deleteMany(args?: unknown): Promise<{ count: number }>;
  };
  // [docs/44 G] Rows that never answered the challenge must not accumulate.
  pushSubscription: {
    deleteMany(args?: unknown): Promise<{ count: number }>;
  };
  // [docs/44 M] Expired membership rows: while they live they still count as
  // readers in `utils/payloadAck.ts`, so an undelivered payload is kept; past
  // the grace window they only block the ack floor and are removed.
  userHiddenConversation: {
    deleteMany(args?: unknown): Promise<{ count: number }>;
  };
  // [AUDIT media retention] Ledger objek R2: objek dengan `deleteAt` dihapus
  // fisik lalu barisnya. Baris tanpa `deleteAt` = objek permanen dan TIDAK
  // boleh dibuang hanya karena umurnya (avatar/grup butuh baris untuk purge).
  uploadedObject: {
    findMany(args?: unknown): Promise<Array<{ objectKey: string }>>;
    deleteMany(args?: unknown): Promise<{ count: number }>;
  };
}

export interface CleanupOptions {
  /** Waktu "sekarang" — selalu disuntik supaya ambang bisa diuji. */
  now?: Date;
  /** Bersihkan baris ter-seal milik akun sebelum akunnya dihapus (docs/28 D8/D9). */
  purgeUser?: (userId: string) => Promise<void>;
  /** [AUDIT media purge] Hapus objek R2 milik akun (ledger) sebelum baris DB. */
  purgeObjects?: (userId: string) => Promise<unknown>;
  /** [AUDIT media purge] Hapus objek R2 untuk story kedaluwarsa. */
  deleteObjects?: (keys: string[]) => Promise<unknown>;
  /** Pencatat: default no-op (test tidak ingin noise, produksi memakai console). */
  log?: (message: string) => void;
}

/** Ambang batas keputusan murni: apakah akun sudah lewat tenggat auto-destruct. */
export function isDeadManSwitchDue(
  user: { lastActiveDay: Date; autoDestructDays: number | null },
  now: Date
): boolean {
  if (!user.autoDestructDays) return false;
  const deadline = new Date(user.lastActiveDay);
  deadline.setDate(deadline.getDate() + user.autoDestructDays);
  return now > deadline;
}

/**
 * Jalankan seluruh pembersihan. Tiap langkah diisolasi; hasilnya selalu berupa
 * laporan (tidak pernah melempar) supaya pemanggil cron maupun endpoint bisa
 * menampilkan keadaan sebenarnya.
 */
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

  // 1. RefreshToken kadaluarsa & revoked yang sudah melewati masa retensi.
  // Revoked yang masih segar SENGAJA disimpan — lihat
  // REVOKED_REFRESH_TOKEN_RETENTION_MS (rantai reuse-detection).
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

  // 2. SessionKey kadaluarsa eksplisit, atau basi (> 30 hari).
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

  // 3. Dead man's switch: akun dorman dihancurkan beserta jejak ter-sealnya.
  await step('account', async () => {
    const candidates = await db.user.findMany({
      where: { autoDestructDays: { not: null } },
      select: { id: true, lastActiveDay: true, autoDestructDays: true },
    });
    for (const user of candidates) {
      if (!isDeadManSwitchDue(user, now)) continue;
      try {
        // [AUDIT account-delete race] Pasang penanda SEBELUM purge supaya
        // presign yang datang di tengah proses ditolak (dan presign yang sudah
        // terlanjur menulis baris ledger dibuang oleh cek ulang di route).
        await db.user.updateMany({
          where: { id: user.id },
          data: { deletionStartedAt: now },
        });
        // Objek dulu, baris kemudian: kegagalan R2 harus membuat percobaan
        // berikutnya masih bisa menemukan objeknya (ledger belum dihapus).
        if (options.purgeObjects) await options.purgeObjects(user.id);
        await purgeUser(user.id);
        await db.user.deleteMany({ where: { id: user.id } });
        report.accounts += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Identitas akun tidak masuk laporan; log server yang menangani detail.
        report.errors.push(`account: ${message}`);
        log(`[Cleanup] gagal menghancurkan akun dorman: ${message}`);
      }
    }
    if (report.accounts > 0) log(`[Cleanup] ${report.accounts} akun dorman dihancurkan.`);
  });

  // 4. Langganan SUBSCRIBER yang jatuh tempo → FREE.
  await step('subscription', async () => {
    const downgraded = await db.user.updateMany({
      where: { subscriptionTier: 'SUBSCRIBER', subscriptionExpiresAt: { lt: now } },
      data: { subscriptionTier: 'FREE', subscriptionExpiresAt: null },
    });
    report.subscriptions = downgraded.count;
    if (downgraded.count > 0) log(`[Cleanup] ${downgraded.count} langganan jatuh tempo → FREE.`);
  });

  // 5b. Mailbox grup kadaluarsa (docs/37 §37.3.2): TTL 7 hari.
  await step('group_mailbox', async () => {
    const deleted = await db.groupMailboxItem.deleteMany({ where: { expiresAt: { lte: now } } });
    report.mailboxItems = deleted.count;
    if (deleted.count > 0) log(`[Cleanup] ${deleted.count} item mailbox grup kadaluarsa dihapus.`);
  });

  // 5a. Laporan lewat retensi (docs/44 D). Detail ter-seal ikut terhapus;
  // tidak ada dedupe plaintext yang perlu dipertahankan.
  await step('report', async () => {
    const deleted = await db.report.deleteMany({ where: { expiresAt: { lte: now } } });
    report.reports = deleted.count;
    if (deleted.count > 0) log(`[Cleanup] ${deleted.count} laporan kadaluarsa dihapus.`);
  });

  // 5a2. Reservasi username kadaluarsa (docs/44 E). Setelah ini username
  // boleh didaftarkan lagi; tidak ada data akun lama yang tersisa di tombstone.
  await step('deleted_account', async () => {
    const deleted = await db.deletedAccount.deleteMany({ where: { expiresAt: { lte: now } } });
    report.deletedAccounts = deleted.count;
    if (deleted.count > 0) log(`[Cleanup] ${deleted.count} reservasi username kadaluarsa dihapus.`);
  });

  // 5d. [docs/44 G] Unverified push subscriptions expire after 24 hours: a row
  // that never proved it can receive must not stay (and never receives a push).
  await step('push_subscription', async () => {
    const staleBefore = new Date(now.getTime() - UNVERIFIED_PUSH_SUBSCRIPTION_TTL_MS);
    const deleted = await db.pushSubscription.deleteMany({
      where: { verifiedAt: null, createdAt: { lte: staleBefore } },
    });
    report.pushSubscriptions = deleted.count;
    if (deleted.count > 0) log(`[Cleanup] ${deleted.count} unverified push subscription removed.`);
  });

  // 5e. [docs/44 M] Membership rows whose token died long ago: they no longer
  // let anyone fetch or sync the conversation, but they keep counting as readers
  // in `utils/payloadAck.ts` and so block the ack floor for ever.
  await step('membership', async () => {
    const expiredBefore = new Date(now.getTime() - MEMBERSHIP_ROW_GRACE_MS);
    const deleted = await db.userHiddenConversation.deleteMany({
      where: { expiresAt: { lte: expiredBefore } },
    });
    report.memberships = deleted.count;
    if (deleted.count > 0) log(`[Cleanup] ${deleted.count} expired membership rows removed.`);
  });

  // 5. Story kadaluarsa: hapus media R2 lalu barisnya (dulu hanya baris DB,
  // sehingga blob terenkripsi tetap bisa diunduh dari bucket).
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

  // 6. Retensi objek R2 per objek: `fileRetention` dari presign disimpan di
  // ledger (`deleteAt`). Cleanup menghapus blob dulu, baru barisnya. Baris
  // tanpa `deleteAt` adalah objek permanen (avatar, lampiran biasa) dan harus
  // tetap ada supaya `DELETE /me` bisa menemukannya.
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
    // `deleteObjectsAndForget` di produksi sudah menghapus baris; deleteMany
    // di sini idempoten dan membuat test/driver lain tetap konsisten.
    await db.uploadedObject.deleteMany({ where: { objectKey: { in: keys } } });
    report.uploadedObjects = keys.length;
    log(`[Cleanup] ${keys.length} objek R2 kedaluwarsa dihapus.`);
  });

  return report;
}
