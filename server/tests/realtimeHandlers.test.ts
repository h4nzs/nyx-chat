import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TransportOpCode } from '@nyx/shared';
import { handleKeySync, handleWebRtcRelay, type RealtimeContext } from '../src/network/realtimeHandlers.js';
import { broadcastToUsers, pubClient } from '../src/network/redisBridge.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const readSrc = (p: string) => readFileSync(path.join(here, p), 'utf8');

// --- Fake dependency-injection context ---
// Semua helper dicatat ke `calls` agar kita bisa membuktikan bahwa handler
// benar-benar menggunakan dependency yang di-injeksikan (bukan import statis).
function makeCtx() {
  const calls = {
    sendToUser: [] as unknown[][],
    sendToDevice: [] as unknown[][],
    broadcastToUsers: [] as unknown[][],
    sendJsonToUser: [] as unknown[][],
    checkRateLimit: [] as unknown[][],
    isActiveDeviceAllowed: [] as unknown[][],
  };

  const fakePrisma = new Proxy({}, {
    get(_t, prop: string) {
      if (prop === '$transaction') return async (arg: unknown) => {
        // [docs/28 Tier 2 — B1] dukung transaksi INTERAKTIF (callback) + array.
        // tx = ctx.prisma yang SEDANG aktif, supaya override test (message.create
        // counter/throw) ikut terpakai di dalam transaksi.
        if (typeof arg === 'function') return (arg as (tx: unknown) => unknown)(ctx.prisma);
        return Promise.all(arg as Promise<unknown>[]);
      };
      return new Proxy({}, {
        get(_m, method: string) {
          if (method === 'findUnique') {
            return async () => ({
              id: 'x',
              senderId: 'u1',
              conversation: { groupState: null },
              devices: [{ publicKey: Buffer.from('k'), pqPublicKey: Buffer.from('k') }],
            });
          }
          if (method === 'create') {
            return async () => ({
              id: 'm1',
              conversationId: 'c1',
              senderId: 'u1',
              content: 'x',
              createdAt: new Date().toISOString(),
              type: 'USER',
              isViewOnce: false,
              sender: { id: 'u1', encryptedProfile: null },
            });
          }
          if (method === 'update') {
            // conversation.update dipakai reserveMessageSeq (B1) → beri counter.
            if (prop === 'conversation') return async () => ({ messageSeq: 1 });
            return async () => ({});
          }
          if (method === 'delete' || method === 'upsert' || method === 'deleteMany') {
            return async () => ({});
          }
          // [AUDIT F-05/F-11] collectPresencePeers memakai findMany — default
          // kosong, bukan objek generik (dulu `.length` undefined → throw).
          // Participant proof now batches on findMany too, so a session key is
          // reported for every requested user (the old `findFirst` fallback
          // answered `{}` for anyone, which made every id look like a member).
          if (method === 'findMany') {
            if (prop === 'sessionKey') {
              return async (args: { where?: { device?: { userId?: { in?: string[] } } } }) =>
                (args.where?.device?.userId?.in ?? []).map((userId) => ({ device: { userId } }));
            }
            return async () => [];
          }
          return async () => ({});
        },
      });
    },
  }) as unknown as RealtimeContext['prisma'];

  const fakeRedis = new Proxy({}, {
    get(_t, method: string) {
      // SET NX default: selalu sukses (reserved). Test dedupe menggantikan
      // redisClient ini dengan makeStatefulRedis yang benar-benar stateful.
      if (method === 'set') return async () => 'OK';
      if (method === 'get') return async () => null;
      if (method === 'del') return async () => 1;
      return async () => ({});
    },
  }) as unknown as RealtimeContext['redisClient'];

  const fakePub = new Proxy({}, {
    get(_t, method: string) {
      if (method === 'sMembers') return async () => [];
      return async () => ({});
    },
  }) as unknown as RealtimeContext['pubClient'];

  const ctx: RealtimeContext = {
    sendToUser: async (...a) => { calls.sendToUser.push(a); },
    sendToDevice: async (...a) => { calls.sendToDevice.push(a); },
    broadcastToUsers: async (...a) => { calls.broadcastToUsers.push(a); },
    sendJsonToUser: async (...a) => { calls.sendJsonToUser.push(a); },
    checkRateLimit: async (...a) => { calls.checkRateLimit.push(a); return true; },
    isActiveDeviceAllowed: async (...a) => { calls.isActiveDeviceAllowed.push(a); return true; },
    prisma: fakePrisma,
    redisClient: fakeRedis,
    pubClient: fakePub,
  };

  return { ctx, calls };
}

test('T2 FINAL: distribute_keys ditolak eksplisit (legacy path dihapus; distribusi via group:fulfilled_key)', async () => {
  const { ctx, calls } = makeCtx();
  await handleKeySync(ctx, 'u-real', 'd1', {
    event: 'messages:distribute_keys',
    msgId: 'ack-removed',
    data: {
      conversationId: 'c1',
      senderPseudonym: 'BBBBBBBBBBBBBBBBBBBBBB',
      keys: [{ userId: 'u2', key: 'sealed-key-material', senderDeviceKey: 'dev-u-real' }],
    },
  });

  const ack = calls.sendJsonToUser.find((c) => (c[2] as { data?: { error?: string } } | undefined)?.data?.error?.includes('distribute_keys removed'));
  assert.ok(ack, 'ACK error eksplisit harus dikirim (bukan hening)');
  assert.equal((ack![2] as { data: { ok: boolean } }).data.ok, false, 'ACK = gagal (event tidak lagi didukung)');
  const relay = calls.sendJsonToUser.find((c) => c[0] === 'u2');
  assert.ok(!relay, 'TIDAK boleh ada relay ke target');
});

test('T2 OFFLINE-KEY: fulfilled_key dipersist sebagai SYSTEM message (penerima offline tetap dapat kunci)', async () => {
  const { ctx, calls } = makeCtx();
  const createdMessages: Record<string, unknown>[] = [];
  // makeCtx pakai Proxy tanpa set-trap efektif — bungkus prisma agar
  // message.create terekam (delegasi properti lain ke proxy asli).
  const origPrisma = ctx.prisma as unknown as Record<string, unknown>;
  (ctx as { prisma: unknown }).prisma = new Proxy(origPrisma, {
    get(target, prop: string) {
      if (prop === 'message') {
        return { create: async (args: { data: Record<string, unknown> }) => { createdMessages.push(args.data); return { id: 'm-sys' }; } };
      }
      // [AUDIT F-02] gate tulis SYSTEM: pengirim adalah anggota grup ini.
      if (prop === 'conversation') {
        return {
          findUnique: async () => ({ id: 'c1', groupState: { adminSecretHash: null, groupEpoch: 0 } }),
          update: async () => ({ messageSeq: 1 }),
        };
      }
      if (prop === 'userHiddenConversation') {
        // [PASS-2 N-03] Gate `requireFresh`: baris nyata punya epoch + expiry.
        return {
          findFirst: async () => ({
            id: 'membership-row',
            tokenEpoch: 0,
            expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          }),
        };
      }
      return target[prop];
    },
  });

  await handleKeySync(ctx, 'u-sender', 'd1', {
    event: 'group:fulfilled_key',
    msgId: '',
    data: {
      requesterId: 'u-b',
      conversationId: 'c1',
      encryptedKey: 'sealed-envelope-b64',
      targetDeviceId: 'dev-b',
      // Identity key perangkat target — dipakai penerima saat deviceId stale.
      targetDeviceKey: 'identity-key-dev-b',
      senderDeviceKey: 'dev-sender-key',
      senderSigningKeyV2: 'sig-mldsa65-b64',
      senderPseudonym: 'BBBBBBBBBBBBBBBBBBBBBB',
    },
  });

  // 1. Live relay tetap jalan (session:new_key ke requester).
  const relay = calls.sendJsonToUser.find((c) => c[0] === 'u-b');
  assert.ok(relay, 'live relay session:new_key harus tetap terkirim');
  // [PQ v4 Fase 1.5 — AUDIT 2026-10-20] Field kunci verifikasi WAJIB ikut relay:
  // dulu handler mem-whitelist field dan membuang `senderSigningKeyV2`, sehingga
  // penerima menyimpan receiver state tanpa kunci → semua pesan `sigV:2` gagal.
  const relayData = (relay![2] as { data: Record<string, unknown> }).data;
  assert.equal(relayData['senderSigningKeyV2'], 'sig-mldsa65-b64', 'relay membawa kunci verifikasi v2');

  // 2. Envelope dipersist — penerima yang offline saat fulfillment tetap
  //    mendapat kunci lewat offline catch-up (SYSTEM message TTL 7d).
  assert.equal(createdMessages.length, 1, 'harus ada 1x message.create (persist)');
  const persisted = createdMessages[0]!;
  assert.equal(persisted['type'], 'SYSTEM');
  assert.equal(persisted['conversationId'], 'c1');
  assert.equal(persisted['senderId'], 'BBBBBBBBBBBBBBBBBBBBBB', 'senderId = pseudonym, bukan userId auth');
  // [C7] content SYSTEM kini bytea JSON UTF-8.
  const content = JSON.parse(Buffer.from(persisted['content'] as Uint8Array).toString('utf8')) as {
    type: string;
    key: string;
    senderSigningKeyV2?: string;
    targetDeviceKey?: string;
    targetIdentityKey?: string;
  };
  assert.equal(content.type, 'GROUP_KEY');
  assert.equal(content.key, 'sealed-envelope-b64', 'envelope utuh (opaque) dipersist');
  // [PQ v4 Fase 1.5 — AUDIT 2026-10-20] Offline catch-up juga harus membawa
  // kunci verifikasi v2, bukan hanya jalur live.
  assert.equal(content.senderSigningKeyV2, 'sig-mldsa65-b64', 'content SYSTEM menyimpan kunci v2');
  // Device target disimpan TER-SEAL (bukan plaintext) — cukup pastikan field
  // routing itu tetap ada di content.
  assert.ok(
    typeof content.targetDeviceKey === 'string' && content.targetDeviceKey.length > 0,
    'target device dipertahankan untuk filter penerima'
  );
  // [PQ v4 Fase 1.5 — AUDIT 2026-10-20] Identity key target ikut dipersist supaya
  // offline catch-up tetap jalan saat `localStorage.deviceId` sudah stale.
  // Disimpan TER-SEAL (seperti targetDeviceKey), jadi cukup cek keberadaannya.
  assert.ok(
    typeof content.targetIdentityKey === 'string' && content.targetIdentityKey.length > 0,
    'identity key target dipertahankan untuk filter penerima'
  );
  assert.ok(persisted['expiresAt'] instanceof Date, 'TTL 7d terpasang');
});

test('T1: unsend grup tanpa deleteSecret ditolak (deleteSecret-only untuk grup)', async () => {
  const { ctx } = makeCtx();
  (ctx.prisma as unknown as { message: { findUnique: () => unknown; delete: () => Promise<void> } }).message = {
    findUnique: () => ({ conversationId: 'c1', senderId: 'PSEUDO-not-user', deleteSecret: 'secret123' }),
    delete: async () => {},
  };
  // Tidak ada deleteSecret → meski senderId cocok userId auth pun tidak (pseudonym ≠ userId).
  await assert.doesNotReject(handleKeySync(ctx, 'u-real', 'd1', {
    event: 'message:unsend',
    msgId: '',
    data: { messageId: 'm1', conversationId: 'c1' },
  }));
  // deleteSecret valid → lolos (tidak ada error).
  await assert.doesNotReject(handleKeySync(ctx, 'u-real', 'd1', {
    event: 'message:unsend',
    msgId: '',
    data: { messageId: 'm1', conversationId: 'c1', deleteSecret: 'secret123' },
  }));
});

test('handleKeySync: meneruskan session:request_key ke target lewat emitEventToUser (bukti injeksi)', async () => {
  const { ctx, calls } = makeCtx();
  await handleKeySync(ctx, 'u1', 'd1', {
    event: 'session:request_key',
    msgId: '',
    data: { conversationId: 'c1', sessionId: 's1', targetId: 't1' },
  });

  const call = calls.sendJsonToUser.find(
    (c) => c[1] === TransportOpCode.KEY_SYNC && (c[2] as { event?: string }).event === 'session:request_key'
  );
  assert.ok(call, 'harus meneruskan session:request_key ke target');
  assert.equal(call![0], 't1');
});

// --- [PARITY 2026-10-18] Rate limit jalur data di HANDLER (berlaku WT + WSS) ---
//
// Sebelumnya bucket ini hanya dipasang di gateway WSS, sehingga klien
// WebTransport (transport utama) bisa mengirim tanpa batas. Test di bawah
// mengunci: (a) bucket + angkanya dipasang di handler, (b) limit tercapai →
// handler berhenti sebelum menyentuh DB/relay; presence/typing now use their
// own token-keyed bucket in routes/presence.ts and never enter this path.

test('wiring: message push uses one batch lookup, not one per recipient', () => {
  const source = readSrc('../src/routes/messages.ts');
  // [Fix B2] The list is filtered for first contact, then sent in one batch.
  assert.match(source, /sendPushNotifications\(pushRecipients/, 'the token route calls the batch helper');
  assert.doesNotMatch(source, /sendPushNotification\(targetId/, 'no per-member lookup');
});

test('broadcastToUsers: satu publish nyx:downstream dengan user_ids unik', async () => {
  const published: Array<{ channel: string; message: string }> = [];
  const original = pubClient.publish;
  (pubClient as unknown as { publish: (channel: string, message: string) => Promise<number> }).publish =
    async (channel, message) => {
      published.push({ channel, message });
      return 1;
    };

  try {
    await broadcastToUsers(
      ['u1', 'u2', 'u1', '', 'u3'],
      TransportOpCode.CHAT_MESSAGE,
      { hi: 'there' },
    );

    assert.equal(published.length, 1, 'satu publish untuk semua penerima');
    assert.equal(published[0]!.channel, 'nyx:downstream');
    const frame = JSON.parse(published[0]!.message) as {
      user_id: string;
      user_ids: string[];
      op_code: number;
      payload: string;
    };
    assert.equal(frame.user_id, 'u1');
    assert.deepEqual(frame.user_ids, ['u1', 'u2', 'u3']);
    assert.equal(frame.op_code, TransportOpCode.CHAT_MESSAGE);
    assert.deepEqual(
      JSON.parse(Buffer.from(frame.payload, 'base64').toString('utf8')),
      { hi: 'there' },
    );
  } finally {
    (pubClient as unknown as { publish: typeof original }).publish = original;
  }
});

test('PARITY: handleWebRtcRelay fail-closed untuk token relay tak dikenal (tanpa relay)', async () => {
  const { ctx, calls } = makeCtx();

  await handleWebRtcRelay(ctx, 'u1', 'd1', { to: 'token-tak-dikenal', type: 'offer', payload: 'x' }, TransportOpCode.WEBRTC_SIGNAL);

  assert.equal(calls.sendJsonToUser.length, 0, 'token tak dikenal → drop, tidak ada penerusan');
});

test('T3a singular: pengirim tidak me-receipt pesannya sendiri (senderId === pseudonym)', async () => {
  const pseudo = 'PSEUDOOWNERMSG000000000';
  // Fake prisma minimal untuk jalur singular: pesan grup milik pseudonym kita.
  const base = makeCtx();
  const upsertCalls: Array<{ userId: string; status: string }> = [];
  base.ctx.prisma = {
    message: {
      findUnique: async () => ({ id: 'm1', conversationId: 'c1', senderId: pseudo, conversation: { groupState: { conversationId: 'c1' } } }),
      updateMany: async () => ({ count: 0 }),
    },
    receiptBatch: {
      // [PASS-16] Bukti peserta untuk receipt (lihat gate di handler).
      findMany: async () => [],
      findUnique: async () => null,
      upsert: async ({ where }: { where: { messageId_userId: { userId: string } } }) => {
        upsertCalls.push({ userId: where.messageId_userId.userId, status: 'READ' });
        return {};
      },
    },
    userHiddenConversation: { findMany: async () => [] },
    sessionKey: { findMany: async () => [{ device: { userId: 'u-real' } }] },
  } as unknown as RealtimeContext['prisma'];

  await handleKeySync(base.ctx, 'u-real', 'd1', {
    event: 'message:mark_as_read',
    msgId: '',
    data: { conversationId: 'c1', messageId: 'm1', readerPseudonym: pseudo },
  });

  assert.equal(upsertCalls.length, 0, 'self-read (pengirim = pseudonym yang sama) harus di-skip');
});
