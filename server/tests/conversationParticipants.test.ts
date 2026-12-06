// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [AUDIT PASS 2 — REG-2/N-02] Bukti peserta per percakapan.
 *
 * Yang dikunci di sini adalah bentuk DATA produksi, bukan fake yang
 * "seharusnya": percakapan 1:1 tidak punya baris `UserHiddenConversation`
 * (klien tidak mengirim `targetDeliveryTokens` untuk 1:1), jadi bukti harus
 * datang dari receipt (`MessageStatus` bertag opaque) atau session key
 * perangkat. Tanpa itu, typing dan pemulihan session key 1:1 mati.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  canReadConversation,
  filterConversationParticipants,
  filterReadableConversations,
  isConversationParticipant,
  MAX_PARTICIPANT_FALLBACK_CHECKS,
  type ConversationParticipantDb,
  type ReadableConversationDb,
  type ReadableConversationsDb,
} from '../src/utils/conversationParticipants.js';
import {
  clearAtRestSecretCacheForTests,
  conversationScopedTag,
  sealAtRest,
} from '../src/utils/atRestSecrets.js';

async function withPepper<T>(pepper: string, fn: () => T | Promise<T>): Promise<T> {
  const prev = process.env.NYX_AT_REST_PEPPER;
  process.env.NYX_AT_REST_PEPPER = pepper;
  clearAtRestSecretCacheForTests();
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.NYX_AT_REST_PEPPER;
    else process.env.NYX_AT_REST_PEPPER = prev;
    clearAtRestSecretCacheForTests();
  }
}

interface FakeOptions {
  conversationId?: string;
  isGroup?: boolean;
  members?: string[];
  /** User yang punya receipt di percakapan itu (tag opaque). */
  receipts?: string[];
  /** User yang punya session key perangkat di percakapan itu. */
  sessionKeys?: string[];
}

async function makeDb (opts: FakeOptions = {}) {
  const conversationId = opts.conversationId ?? 'c1';
  const sealed = new Map<string, string>();
  for (const member of opts.members ?? []) sealed.set(await sealAtRest(member), member);
  const receiptTags = new Map<string, string>();
  for (const userId of opts.receipts ?? []) {
    receiptTags.set(conversationScopedTag(conversationId, userId), userId);
  }
  const sessionUsers = new Set(opts.sessionKeys ?? []);
  const calls = { membership: 0, receipt: 0, sessionKey: 0 };

  const db: ReadableConversationDb = {
    conversation: {
      async findUnique (args) {
        return args.where.id === conversationId ? { isGroup: opts.isGroup === true } : null;
      },
    },
    userHiddenConversation: {
      async findMany (args) {
        calls.membership += 1;
        const where = args.where as { conversationId?: string; userId?: { in?: string[] } };
        if (where.conversationId !== conversationId) return [];
        const candidates = where.userId?.in ?? [];
        return candidates.filter((candidate) => sealed.has(candidate)).map((userId) => ({ userId }));
      },
    },
    messageStatus: {
      async findFirst (args) {
        calls.receipt += 1;
        const where = args.where as { userId?: string; message?: { conversationId?: string } };
        // Receipt WAJIB ter-scope ke pesan di percakapan yang dimaksud.
        if (where.message?.conversationId !== conversationId) return null;
        return typeof where.userId === 'string' && receiptTags.has(where.userId) ? { id: 'receipt' } : null;
      },
    },
    sessionKey: {
      async findFirst (args) {
        calls.sessionKey += 1;
        const where = args.where as { conversationId?: string; device?: { userId?: string } };
        if (where.conversationId !== conversationId) return null;
        const userId = where.device?.userId;
        return typeof userId === 'string' && sessionUsers.has(userId) ? { id: 'sk' } : null;
      },
    },
  };

  return { db, calls };
}

test('bukti 1: baris keanggotaan (userId ter-seal) → peserta', async () => {
  await withPepper('p-participants', async () => {
    const { db, calls } = await makeDb({ members: ['u-a'] });
    assert.equal(await isConversationParticipant(db, 'c1', 'u-a'), true);
    assert.equal(calls.receipt, 0, 'query receipt tidak perlu dijalankan bila keanggotaan cukup');
  });
});

test('bukti 2: receipt ber-tag opaque di percakapan itu → peserta (kasus 1:1)', async () => {
  await withPepper('p-participants', async () => {
    const { db, calls } = await makeDb({ receipts: ['u-b'] });
    assert.equal(await isConversationParticipant(db, 'c1', 'u-b'), true);
    assert.equal(calls.membership, 1, 'keanggotaan tetap dicoba lebih dulu (satu query)');
  });
});

test('bukti 3: session key perangkat pada percakapan itu → peserta', async () => {
  await withPepper('p-participants', async () => {
    const { db } = await makeDb({ sessionKeys: ['u-c'] });
    assert.equal(await isConversationParticipant(db, 'c1', 'u-c'), true);
  });
});

test('tanpa bukti → bukan peserta (fail-closed)', async () => {
  await withPepper('p-participants', async () => {
    const { db } = await makeDb({ members: ['u-a'], receipts: ['u-b'], sessionKeys: ['u-c'] });
    assert.equal(await isConversationParticipant(db, 'c1', 'u-stranger'), false);
    assert.equal(await isConversationParticipant(db, 'c1', ''), false);
    assert.equal(await isConversationParticipant(db, 'c1', 'x'.repeat(65)), false);
    assert.equal(await isConversationParticipant(db, 'c1', 42), false);
  });
});

test('gate baca grup: hanya baris keanggotaan; SessionKey/receipt tidak menyelamatkan anggota yang di-kick', async () => {
  await withPepper('p-gate-group', async () => {
    const member = await makeDb({ isGroup: true, members: ['u-a'], sessionKeys: ['u-a'], receipts: ['u-a'] });
    assert.equal(await canReadConversation(member.db, 'c1', 'u-a'), true);

    // Baris keanggotaan sudah dihapus (kick), tetapi SessionKey + receipt
    // perangkat lama masih ada di DB. Gate grup TIDAK boleh memakai keduanya.
    const kicked = await makeDb({ isGroup: true, sessionKeys: ['u-a'], receipts: ['u-a'] });
    assert.equal(await canReadConversation(kicked.db, 'c1', 'u-a'), false);
  });
});

test('gate baca 1:1: SessionKey tetap sah karena tidak ada roster', async () => {
  await withPepper('p-gate-direct', async () => {
    const { db } = await makeDb({ isGroup: false, sessionKeys: ['u-a'] });
    assert.equal(await canReadConversation(db, 'c1', 'u-a'), true);
    assert.equal(await canReadConversation(db, 'c-unknown', 'u-a'), false);
  });
});

test('bukti ter-scope ke conversationId — anggota grup lain tidak lolos', async () => {
  await withPepper('p-participants', async () => {
    const { db } = await makeDb({ members: ['u-a'], receipts: ['u-a'], sessionKeys: ['u-a'] });
    assert.equal(
      await isConversationParticipant(db, 'c-other', 'u-a'),
      false,
      'keanggotaan/receipt/session key di c1 tidak boleh dipakai untuk percakapan lain (N-02)'
    );
  });
});

test('filterConversationParticipants: gabungan keanggotaan + receipt, dedupe, buang nilai rusak', async () => {
  await withPepper('p-participants', async () => {
    const { db } = await makeDb({ members: ['u-a'], receipts: ['u-b'] });
    const allowed = await filterConversationParticipants(
      db,
      'c1',
      ['u-a', 'u-b', 'u-b', 'u-stranger', null, 123, '', 'y'.repeat(65)]
    );
    assert.deepEqual(allowed, ['u-a', 'u-b']);
  });
});

/**
 * [AUDIT P18-03] Fake DB untuk saringan baca banyak percakapan. Bentuk barisnya
 * nyata: keanggotaan ter-seal, receipt bertag per percakapan, session key
 * terikat perangkat. `devices` kosong = user tidak punya perangkat terdaftar.
 */
async function makeReadableDb (opts: {
  members?: Record<string, string[]>;
  receipts?: Record<string, string[]>;
  sessionKeys?: Record<string, string[]>;
  devices?: string[];
  user?: string;
  isGroup?: Record<string, boolean>;
} = {}) : Promise<ReadableConversationsDb> {
  const user = opts.user ?? 'u-a';
  const sealedMembers = new Map<string, Map<string, string>>();
  for (const [conv, users] of Object.entries(opts.members ?? {})) {
    const map = new Map<string, string>();
    for (const member of users) map.set(await sealAtRest(member), member);
    sealedMembers.set(conv, map);
  }
  const devices = opts.devices ?? ['d1'];
  const receiptTags = new Map<string, Set<string>>();
  for (const [conv, users] of Object.entries(opts.receipts ?? {})) {
    const set = new Set<string>();
    for (const member of users) set.add(conversationScopedTag(conv, member));
    receiptTags.set(conv, set);
  }

  return {
    conversation: {
      async findMany (args) {
        return args.where.id.in.map((id) => ({ id, isGroup: opts.isGroup?.[id] === true }));
      },
    },
    userHiddenConversation: {
      async findMany (args) {
        const inConvs = args.where.conversationId.in;
        const candidates = args.where.userId.in;
        const rows: Array<{ conversationId: string }> = [];
        for (const conv of inConvs) {
          const map = sealedMembers.get(conv);
          if (!map) continue;
          if (candidates.some((candidate) => map.has(candidate))) rows.push({ conversationId: conv });
        }
        return rows;
      },
    },
    device: {
      async findMany (args) {
        // Kepemilikan perangkat yang menentukan: user lain tidak mendapat
        // deviceId, sehingga jalur SessionKey tidak bisa dipakai.
        if (args.where.userId !== user) return [];
        return devices.map((id) => ({ id }));
      },
    },
    sessionKey: {
      async findMany (args) {
        if (devices.length === 0) return [];
        const allowed = new Set(args.where.conversationId.in);
        return Object.entries(opts.sessionKeys ?? {})
          .filter(([conv, users]) => allowed.has(conv) && users.includes(user))
          .map(([conv]) => ({ conversationId: conv }));
      },
    },
    messageStatus: {
      async findMany (args) {
        const allowed = new Set(args.where.message.conversationId.in);
        const rows: Array<{ message: { conversationId: string } }> = [];
        for (const [conv, tags] of receiptTags) {
          if (!allowed.has(conv)) continue;
          if (args.where.userId.in.some((tag) => tags.has(tag))) {
            rows.push({ message: { conversationId: conv } });
          }
        }
        return rows;
      },
    },
  };
}

test('filterReadableConversations: keanggotaan, session key, dan receipt digabung dalam satu saringan', async () => {
  await withPepper('p-readable', async () => {
    const db = await makeReadableDb({
      members: { c1: ['u-a'] },
      receipts: { c2: ['u-a'] },
      sessionKeys: { c3: ['u-a'] },
      devices: ['d1'],
    });
    assert.deepEqual(
      await filterReadableConversations(db, 'u-a', ['c1', 'c2', 'c3', 'c4', 'c1']),
      ['c1', 'c2', 'c3'],
    );
    assert.deepEqual(await filterReadableConversations(db, 'u-stranger', ['c1', 'c2', 'c3']), []);
  });
});

test('filterReadableConversations: grup tanpa baris keanggotaan tidak lolos walau punya SessionKey', async () => {
  await withPepper('p-readable-group', async () => {
    const db = await makeReadableDb({
      isGroup: { g1: true, g2: true },
      members: { g2: ['u-a'] },
      sessionKeys: { g1: ['u-a'] },
      devices: ['d1'],
    });
    assert.deepEqual(await filterReadableConversations(db, 'u-a', ['g1', 'g2']), ['g2']);
  });
});

test('filterReadableConversations: tanpa perangkat, session key tidak menjadi bukti', async () => {
  await withPepper('p-readable-2', async () => {
    const db = await makeReadableDb({
      sessionKeys: { c1: ['u-a'] },
      devices: [],
    });
    assert.deepEqual(await filterReadableConversations(db, 'u-a', ['c1']), []);
  });
});

test('filterConversationParticipants: fallback per-kandidat dibatasi (anti N+1 liar)', async () => {
  await withPepper('p-participants', async () => {
    const ghosts = Array.from({ length: MAX_PARTICIPANT_FALLBACK_CHECKS + 4 }, (_, i) => `ghost-${i}`);
    const { db, calls } = await makeDb({ members: [], receipts: [] });
    const allowed = await filterConversationParticipants(db, 'c1', ghosts);
    assert.deepEqual(allowed, []);
    assert.equal(
      calls.receipt,
      MAX_PARTICIPANT_FALLBACK_CHECKS,
      `paling banyak ${MAX_PARTICIPANT_FALLBACK_CHECKS} kandidat non-anggota diperiksa`
    );
  });
});

test('filterConversationParticipants: target grup yang punya baris tidak kena batas fallback', async () => {
  await withPepper('p-participants', async () => {
    const members = Array.from({ length: MAX_PARTICIPANT_FALLBACK_CHECKS + 4 }, (_, i) => `u-${i}`);
    const { db, calls } = await makeDb({ members });
    const allowed = await filterConversationParticipants(db, 'c1', members);
    assert.deepEqual(allowed, members);
    assert.equal(calls.receipt, 0, 'semua target dikenali dari satu query keanggotaan');
  });
});

test('filterConversationParticipants: input kosong tidak menyentuh DB', async () => {
  await withPepper('p-participants', async () => {
    const { db, calls } = await makeDb();
    assert.deepEqual(await filterConversationParticipants(db, 'c1', []), []);
    assert.equal(calls.membership, 0);
  });
});

test('gate tulis: `isGroup` + roster dari pemanggil dipakai apa adanya', async () => {
  await withPepper('p-write-hints', async () => {
    const { db, calls } = await makeDb({ isGroup: true, members: ['u-a'] });
    let conversationReads = 0;
    const spy: ReadableConversationDb = {
      ...db,
      conversation: {
        async findUnique (args) {
          conversationReads += 1;
          return db.conversation.findUnique(args);
        },
      },
    };
    const roster = new Set(['u-a']);

    assert.equal(await canReadConversation(spy, 'c1', 'u-a', { isGroup: true, members: roster }), true);
    // Anggota yang sudah di-kick tidak ada di roster → ditolak walau punya
    // receipt/SessionKey lama (aturan grup).
    assert.equal(await canReadConversation(spy, 'c1', 'u-kicked', { isGroup: true, members: roster }), false);
    assert.equal(conversationReads, 0, 'isGroup dari pemanggil: Conversation tidak dibaca dua kali');
    assert.equal(calls.membership, 0, 'roster dari pemanggil: keanggotaan tidak di-query dua kali');
  });
});

test('saringan penerima melempar galat DB (bukan sukses tanpa penerima)', async () => {
  await withPepper('p-participants-fail', async () => {
    const { db } = await makeDb({ members: ['u-a'] });
    const broken: ConversationParticipantDb = {
      ...db,
      userHiddenConversation: {
        async findMany () { throw new Error('db down'); },
      },
    };

    await assert.rejects(
      filterConversationParticipants(broken, 'c1', ['u-a', 'u-b']),
      /db down/,
      'jalur tulis harus gagal terlihat, bukan 201 tanpa relay',
    );
    // Gate satu-kandidat tetap fail-closed (tanpa crash) untuk event realtime.
    assert.equal(await isConversationParticipant(broken, 'c1', 'u-a'), false);
  });
});

test('saringan penerima memakai roster pemanggil; hanya kandidat di luar roster di-query', async () => {
  await withPepper('p-participants-reuse', async () => {
    const { db, calls } = await makeDb({ members: ['u-stranger'] });
    const allowed = await filterConversationParticipants(
      db,
      'c1',
      ['u-a', 'u-stranger'],
      new Set(['u-a']),
    );

    assert.deepEqual(allowed, ['u-a', 'u-stranger']);
    assert.equal(calls.membership, 1, 'hanya kandidat di luar roster yang diperiksa');
  });
});
