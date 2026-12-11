// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/28 Tier 1.2 — D2 lanjutan] Routing identity `UserHiddenConversation`.
 *
 * Kolom itu dulu menyimpan userId ASLI tiap anggota (routing-only, tapi di dump
 * ia = daftar keanggotaan: siapa di grup mana). Sekarang nilainya di-seal
 * (AEAD deterministik, kunci dari pepper) sehingga:
 *   - server tetap bisa membukanya untuk push/sweeper/broadcast,
 *   - dump saja tidak bisa membaca keanggotaan,
 *   - lookup/upsert tetap deterministik (nilai kanonik = seal tunggal).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { conversationScopedTag, openAtRest } from '../src/utils/atRestSecrets.js';
import {
  deleteMembership,
  findMembership,
  purgeSealedUserRows,
  removeMembershipAndNotify,
  resolveRoutingUser,
  revokeConversationTokens,
  routingCandidates,
  routingIdentity,
  upsertMembership,
  upsertMemberships,
  type MembershipBatchPrisma,
  type SealedOwnedRowsPrisma,
} from '../src/utils/routingIdentity.js';
import { hashGroupToken } from '../src/utils/groupTokens.js';

// Token uji 43-char (validasi bentuk tidak dilakukan di util, tapi ini bentuk nyata).
const TOKEN_1 = 'A'.repeat(43);
const TOKEN_2 = 'B'.repeat(43);

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(path.join(here, p), 'utf8');

type UhcRow = {
  id: string;
  userId: string | null;
  conversationId: string;
  tokenHash: string;
  tokenEpoch: number;
  readerTag?: string;
  expiresAt: Date;
};

/** Fake minimal: menyimpan baris in-memory supaya alur upsert/delete bisa diuji. */
function makeFake(rows: UhcRow[] = []): {
  prisma: MembershipBatchPrisma;
  rows: UhcRow[];
  log: string[];
} {
  const log: string[] = [];
  const prisma: MembershipBatchPrisma = {
    userHiddenConversation: {
      findFirst: async ({ where }) => {
        log.push('findFirst');
        const conversationId = (where.conversationId as string | undefined) ?? undefined;
        const userIdFilter = where.userId as { in?: string[] } | undefined;
        const candidates = userIdFilter?.in ?? [];
        const found = rows.find(
          (r) =>
            (conversationId === undefined || r.conversationId === conversationId) &&
            r.userId !== null &&
            candidates.includes(r.userId)
        );
        return found ? { id: found.id, tokenHash: found.tokenHash } : null;
      },
      update: async ({ where, data }) => {
        log.push('update');
        const row = rows.find((r) => r.id === where.id);
        if (row) {
          if (data.tokenHash !== undefined) row.tokenHash = data.tokenHash as string;
          if (data.tokenEpoch !== undefined) row.tokenEpoch = data.tokenEpoch as number;
          if (data.expiresAt !== undefined) row.expiresAt = data.expiresAt as Date;
        }
        return row;
      },
      create: async ({ data }) => {
        log.push('create');
        const row: UhcRow = { id: `row-${rows.length + 1}`, ...data };
        rows.push(row);
        return row;
      },
      deleteMany: async ({ where }) => {
        log.push('deleteMany');
        const conversationId = where.conversationId as string | undefined;
        const candidates = (where.userId as { in?: string[] } | undefined)?.in ?? [];
        const before = rows.length;
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          const r = rows[i]!;
          if (r.conversationId === conversationId && r.userId !== null && candidates.includes(r.userId)) {
            rows.splice(i, 1);
          }
        }
        return { count: before - rows.length };
      },
      findMany: async ({ where }) => {
        log.push('findMany');
        const conversationId = where.conversationId as string | undefined;
        const candidates = (where.userId as { in?: string[] } | undefined)?.in ?? [];
        return rows
          .filter((row) =>
            (conversationId === undefined || row.conversationId === conversationId) &&
            row.userId !== null && candidates.includes(row.userId))
          .map((row) => ({ id: row.id, userId: row.userId, tokenHash: row.tokenHash }));
      },
      createMany: async ({ data }) => {
        log.push('createMany');
        for (const row of data) rows.push({ id: `row-${rows.length + 1}`, ...row });
        return { count: data.length };
      },
      updateMany: async ({ where, data }) => {
        log.push('updateMany');
        let count = 0;
        for (const row of rows) {
          if (!where.id.in.includes(row.id)) continue;
          row.expiresAt = data.expiresAt;
          count += 1;
        }
        return { count };
      },
    },
  };
  return { prisma, rows, log };
}

test('routingIdentity: sealed deterministik, bukan userId, bisa dibuka server', async () => {
  const sealed = await routingIdentity('u-han');
  assert.notEqual(sealed, 'u-han', 'nilai DB bukan userId asli (D2)');
  assert.equal(await routingIdentity('u-han'), sealed, 'deterministik → indeks [userId, conversationId] tetap jalan');
  assert.equal(await openAtRest(sealed), 'u-han', 'server masih bisa membuka untuk routing');
  assert.notEqual(await routingIdentity('u-ken'), sealed, 'user berbeda → nilai berbeda');
});

test('routingCandidates: satu nilai kanonik (sealed), tanpa kandidat plaintext', async () => {
  const candidates = await routingCandidates('u-han');
  assert.deepEqual(candidates, [await routingIdentity('u-han')]);
  assert.notEqual(candidates[0], 'u-han', 'userId asli tidak pernah jadi kandidat');
});

test('resolveRoutingUser: sealed → userId, plaintext/kosong → null', async () => {
  assert.equal(await resolveRoutingUser(await routingIdentity('u-han')), 'u-han');
  assert.equal(await resolveRoutingUser('u-plaintext'), null, 'nilai plaintext tidak lagi dikenali');
  assert.equal(await resolveRoutingUser(null), null);
  assert.equal(await resolveRoutingUser(''), null);
});

test('upsertMembership: baris baru disimpan ter-seal (bukan userId asli)', async () => {
  const { prisma, rows } = makeFake();
  await upsertMembership(prisma, { userId: 'u-han', conversationId: 'c1', token: TOKEN_1 });

  assert.equal(rows.length, 1);
  assert.notEqual(rows[0]!.userId, 'u-han');
  assert.equal(await openAtRest(rows[0]!.userId), 'u-han', 'routing tetap bisa menemukan user');
  assert.match(rows[0]!.tokenHash, /^[a-f0-9]{64}$/, 'token disimpan sebagai SHA-256 hex');
  assert.equal(rows[0]!.tokenHash, hashGroupToken(TOKEN_1), 'hash cocok dengan token mentah');
  assert.equal(
    rows[0]!.readerTag,
    conversationScopedTag('c1', 'u-han'),
    'readerTag is the same value the receipt/view-once readers derive',
  );
});

test('upsertMembership: baris plaintext lama tidak dikenali → baris baru ber-seal', async () => {
  // Tidak ada lagi baris plaintext di DB (reset + purge). Kalaupun ada, ia
  // tidak bisa dicocokkan oleh nilai kanonik sealed dan akan dibiarkan sebagai
  // sisa lama — bukan di-upgrade diam-diam (FK/NOT NULL sudah tidak menyisakan
  // jalur itu). Yang penting: penulisan baru selalu ber-seal.
  const { prisma, rows, log } = makeFake([
    { id: 'row-1', userId: 'u-han', conversationId: 'c1', tokenHash: 'old', tokenEpoch: 0, expiresAt: new Date() },
  ]);

  await upsertMembership(prisma, { userId: 'u-han', conversationId: 'c1', token: TOKEN_2 });

  assert.deepEqual(log, ['findFirst', 'create'], 'tidak cocok → baris baru dibuat');
  const created = rows[1]!;
  assert.notEqual(created.userId, 'u-han');
  assert.equal(await openAtRest(created.userId), 'u-han', 'baris baru ter-seal');
  assert.equal(created.tokenHash, hashGroupToken(TOKEN_2));
});

test('upsertMembership: pengulangan resmi mengganti token (rotasi)', async () => {
  const { prisma, rows } = makeFake();
  await upsertMembership(prisma, { userId: 'u-han', conversationId: 'c1', token: TOKEN_1 });
  await upsertMembership(prisma, { userId: 'u-han', conversationId: 'c1', token: TOKEN_2 });

  assert.equal(rows.length, 1, 'sealed deterministik → findFirst menemukan baris yang sama');
  assert.equal(rows[0]!.tokenHash, hashGroupToken(TOKEN_2));
});

test('upsertMembership createOnly: token dari pesan tidak menimpa token anggota', async () => {
  const { prisma, rows, log } = makeFake();
  await upsertMembership(prisma, { userId: 'u-han', conversationId: 'c1', token: TOKEN_1 });
  await upsertMembership(prisma, {
    userId: 'u-han', conversationId: 'c1', token: TOKEN_2, createOnly: true,
  });

  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.tokenHash, hashGroupToken(TOKEN_1), 'token lama harus bertahan');
  assert.deepEqual(log, ['findFirst', 'create', 'findFirst'], 'token berbeda tidak di-update');
});

test('upsertMembership createOnly: token yang sama memperpanjang expiry', async () => {
  const oldExpiry = new Date('2026-01-01T00:00:00.000Z');
  const newExpiry = new Date('2026-02-01T00:00:00.000Z');
  const { prisma, rows, log } = makeFake([
    {
      id: 'row-1',
      userId: await routingIdentity('u-han'),
      conversationId: 'c1',
      tokenHash: hashGroupToken(TOKEN_1),
      tokenEpoch: 0,
      expiresAt: oldExpiry,
    },
  ]);

  await upsertMembership(prisma, {
    userId: 'u-han',
    conversationId: 'c1',
    token: TOKEN_1,
    createOnly: true,
    expiresAt: newExpiry,
  });

  assert.equal(rows[0]!.tokenHash, hashGroupToken(TOKEN_1), 'token tidak berubah');
  assert.equal(rows[0]!.expiresAt.toISOString(), newExpiry.toISOString(), 'sliding refresh tetap jalan');
  assert.deepEqual(log, ['findFirst', 'update'], 'hanya expiry yang ditulis');
});

test('upsertMemberships: 500 anggota ditulis lewat satu findMany + satu createMany', async () => {
  const { prisma, rows, log } = makeFake();
  const inputs = Array.from({ length: 500 }, (_, index) => ({
    userId: `user-${index}`,
    token: `${index.toString(36).padStart(8, '0')}${'A'.repeat(35)}`,
    tokenEpoch: 7,
  }));

  const result = await upsertMemberships(prisma, 'c1', inputs);

  assert.equal(result.created, 500);
  assert.equal(rows.length, 500);
  assert.deepEqual(log, ['findMany', 'createMany'], 'bukan 2 query per anggota');
  assert.ok(rows.every((row) => row.userId && row.userId !== 'user-0'), 'semua routing id ter-seal');
  assert.ok(rows.every((row) => row.tokenEpoch === 7), 'epoch dari pemanggil tidak jatuh ke 0');
});

test('upsertMemberships createOnly: token anggota lama tidak tertimpa', async () => {
  const { prisma, rows, log } = makeFake([
    {
      id: 'row-1',
      userId: await routingIdentity('u-han'),
      conversationId: 'c1',
      tokenHash: hashGroupToken(TOKEN_1),
      tokenEpoch: 0,
      expiresAt: new Date('2026-01-01T00:00:00.000Z'),
    },
  ]);

  const result = await upsertMemberships(
    prisma,
    'c1',
    [{ userId: 'u-han', token: TOKEN_2 }],
    { createOnly: true },
  );

  assert.equal(result.skipped, 1);
  assert.equal(rows[0]!.tokenHash, hashGroupToken(TOKEN_1));
  assert.deepEqual(log, ['findMany'], 'token berbeda tidak ditulis');
});

test('upsertMemberships createOnly: token sama memperpanjang expiry secara batch', async () => {
  const oldExpiry = new Date('2026-01-01T00:00:00.000Z');
  const { prisma, rows, log } = makeFake([
    {
      id: 'row-1',
      userId: await routingIdentity('u-han'),
      conversationId: 'c1',
      tokenHash: hashGroupToken(TOKEN_1),
      tokenEpoch: 0,
      expiresAt: oldExpiry,
    },
  ]);

  const result = await upsertMemberships(
    prisma,
    'c1',
    [{ userId: 'u-han', token: TOKEN_1 }],
    { createOnly: true },
  );

  assert.equal(result.extended, 1);
  assert.ok(rows[0]!.expiresAt > oldExpiry);
  assert.deepEqual(log, ['findMany', 'updateMany']);
});

test('findMembership/deleteMembership: mengenali baris sealed saja', async () => {
  const sealedRow = makeFake([
    { id: 'row-1', userId: await routingIdentity('u-han'), conversationId: 'c1', tokenHash: 'h1', tokenEpoch: 0, expiresAt: new Date() },
  ]);
  assert.equal(await findMembership(sealedRow.prisma, { userId: 'u-han', conversationId: 'c1' }), true);
  assert.equal(await deleteMembership(sealedRow.prisma, { userId: 'u-han', conversationId: 'c1' }), 1);
  assert.equal(sealedRow.rows.length, 0);

  const plaintextRow = makeFake([
    { id: 'row-1', userId: 'u-plaintext', conversationId: 'c2', tokenHash: 'h2', tokenEpoch: 0, expiresAt: new Date() },
  ]);
  assert.equal(await findMembership(plaintextRow.prisma, { userId: 'u-plaintext', conversationId: 'c2' }), false);
  assert.equal(await deleteMembership(plaintextRow.prisma, { userId: 'u-plaintext', conversationId: 'c2' }), 0);

  const empty = makeFake();
  assert.equal(await findMembership(empty.prisma, { userId: 'u-x', conversationId: 'c9' }), false);
  assert.equal(await deleteMembership(empty.prisma, { userId: 'u-x', conversationId: 'c9' }), 0);
});

test('removeMembershipAndNotify: delete gagal → event removal tidak dikirim', async () => {
  const { prisma } = makeFake([
    { id: 'row-1', userId: await routingIdentity('u-han'), conversationId: 'c1', tokenHash: 'h1', tokenEpoch: 0, expiresAt: new Date() },
  ]);
  prisma.userHiddenConversation.deleteMany = async () => { throw new Error('db down'); };
  let notified = 0;

  await assert.rejects(
    removeMembershipAndNotify(prisma, { userId: 'u-han', conversationId: 'c1' }, async () => { notified += 1; }),
    /db down/,
  );
  assert.equal(notified, 0, 'klien tidak boleh melihat removed sebelum baris terhapus');
});

test('purgeSealedUserRows: bersihkan keanggotaan ber-seal, story, dan block', async () => {
  // [BUGFIX 2026-10-09] UserHiddenConversation tidak punya FK ke User lagi
  // (nilai kolom ter-seal), jadi pembersihan saat akun dihapus harus eksplisit.
  const tag = await routingIdentity('u-han');
  const rows: UhcRow[] = [
    { id: 'row-1', userId: tag, conversationId: 'c1', tokenHash: 'h1', tokenEpoch: 0, expiresAt: new Date() },
    { id: 'row-2', userId: await routingIdentity('u-other'), conversationId: 'c1', tokenHash: 'h3', tokenEpoch: 0, expiresAt: new Date() },
  ];
  const calls: string[] = [];

  const prisma: SealedOwnedRowsPrisma = {
    userHiddenConversation: {
      deleteMany: async ({ where }) => {
        calls.push('membership');
        const candidates = (where.userId as { in: string[] }).in;
        const before = rows.length;
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          const r = rows[i]!;
          if (r.userId !== null && candidates.includes(r.userId)) rows.splice(i, 1);
        }
        return { count: before - rows.length };
      },
    },
    story: {
      deleteMany: async ({ where }) => {
        // [docs/37 §37.4 P6] story dihapus dengan SELURUH kandidat kunci seal
        // (aktif + legacy), jadi bentuk `in` yang benar — bukan nilai tunggal.
        const candidates = (where as { authorTag: { in: string[] } }).authorTag.in;
        assert.ok(candidates.includes(tag), 'kandidat memuat tag kunci aktif');
        calls.push('story');
        return { count: 1 };
      },
    },
    blockedUser: {
      deleteMany: async ({ where }) => {
        calls.push('blockedUser');
        assert.ok(Array.isArray((where as { OR?: unknown[] }).OR), 'block user/blokir dicari via OR');
        return { count: 2 };
      },
    },
    report: {
      deleteMany: async ({ where }) => {
        calls.push('report');
        assert.ok(Array.isArray((where as { OR?: unknown[] }).OR), 'laporan dicari via OR pelapor/terlapor');
        return { count: 1 };
      },
    },
  };

  await purgeSealedUserRows(prisma, 'u-han');

  assert.deepEqual(rows.map((r) => r.id), ['row-2'], 'baris user lain tidak ikut terhapus');
  assert.deepEqual(calls, ['membership', 'story', 'blockedUser', 'report']);
});

test('Tier 1.2 wiring: tidak ada penulisan userId mentah ke UserHiddenConversation', () => {
  const handlers = read('../src/network/realtimeHandlers.ts');
  const messages = read('../src/routes/messages.ts');
  const conversations = read('../src/routes/conversations.ts');
  const sweeper = read('../src/jobs/messageSweeper.ts');
  const users = read('../src/routes/users.ts');
  const presence = read('../src/utils/conversationPresence.ts');

  for (const [name, src] of [['realtimeHandlers', handlers], ['messages', messages], ['conversations', conversations]] as const) {
    assert.doesNotMatch(src, /userHiddenConversation\.upsert\(/, `${name}: penulisan wajib lewat upsertMembership (sealing)`);
    assert.doesNotMatch(
      src,
      /userHiddenConversation\.delete\(\{[\s\S]{0,80}userId_conversationId/,
      `${name}: revocation wajib lewat deleteMembership (nilai kanonik sealed)`
    );
  }

  assert.equal(
    (handlers.match(/upsertMemberships?\(/g) || []).length + (messages.match(/upsertMemberships?\(/g) || []).length + (conversations.match(/upsertMemberships?\(/g) || []).length,
    3,
    'tiga jalur penulisan keanggotaan memakai helper (chat send pindah ke REST)'
  );

  assert.match(
    messages,
    /tokenEpoch: conversation\.groupState\?\.groupEpoch \?\? 0/,
    'messages: baris keanggotaan baru memakai epoch grup saat ini'
  );

  assert.match(sweeper, /resolveUser: \(stored\) => resolveRoutingUser\(stored\)/, 'sweeper membuka routing identity sebelum notifikasi');
  assert.match(users, /await resolveRoutingUser\(p\.userId\)/, 'broadcast profil membuka routing identity peer');
  assert.match(presence, /openAtRest\(row\.userId\)/, 'presence membuka routing identity peer');
  assert.match(presence, /conversationScopedTag\(/, 'presence memakai tag per-conversation');
});

test('revokeConversationTokens: bumps every membership epoch of the account', async () => {
  const updates: Array<Record<string, unknown>> = [];
  const prisma = {
    userHiddenConversation: {
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        updates.push({ where, data });
        return { count: 3 };
      },
    },
  };

  const count = await revokeConversationTokens(prisma, 'u-han');

  assert.equal(count, 3);
  const [update] = updates;
  const candidates = (update!.where as { userId: { in: string[] } }).userId.in;
  assert.deepEqual(candidates, await routingCandidates('u-han'), 'sealed routing value, not the raw userId');
  assert.deepEqual(update!.data, { tokenEpoch: { increment: 1 } }, 'epoch bump keeps the token hash usable after re-sync');
});
