// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [AUDIT 2026-10-31] Otorisasi event realtime yang mengubah/menghapus data.
 *
 * Tiga skenario dari laporan audit, diuji di level handler:
 *  - F-01 view-once open now lives on the token REST route; the account socket
 *    event was removed so a third party cannot reach it at all.
 *  - F-02 `group:fulfilled_key` dari non-anggota tanpa admin capability token
 *    tidak boleh menulis baris SYSTEM.
 *  - F-05 `typing` dengan target di luar peer / melebihi cap tidak dikirim.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  handleKeySync,
  type RealtimeContext,
} from '../src/network/realtimeHandlers.js';

interface SentCall {
  target: string;
  opCode: number;
  data: unknown;
}

function makeCtx (prisma: Record<string, unknown>, redis?: RealtimeContext['redisClient']) {
  const sent: SentCall[] = [];
  const ctx = {
    sendToUser: async () => {},
    sendToDevice: async () => {},
    broadcastToUsers: async () => {},
    sendJsonToUser: async (target: string, opCode: number, data: unknown) => {
      sent.push({ target, opCode, data });
    },
    checkRateLimit: async () => true,
    isActiveDeviceAllowed: async () => true,
    prisma: prisma as unknown as RealtimeContext['prisma'],
    redisClient: redis ?? ({} as RealtimeContext['redisClient']),
    pubClient: {} as RealtimeContext['pubClient'],
  } as unknown as RealtimeContext;
  return { ctx, sent };
}

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

// ============================================================================
// F-02 — group:fulfilled_key
// ============================================================================

function makeGroupWriteCtx (opts: { member: boolean; adminToken?: string; isGroup?: boolean }) {
  let creates = 0;
  const adminSecretHash = opts.adminToken ? sha256(opts.adminToken) : null;
  const prisma: Record<string, unknown> = {
    conversation: {
      findUnique: async () => ({
        id: 'c1',
        groupState: (opts.isGroup ?? true)
          ? { adminSecretHash, groupEpoch: 0 }
          : null,
      }),
      update: async () => ({ messageSeq: 1 }),
    },
    message: {
      create: async () => {
        creates += 1;
        return { id: 'sys-1' };
      },
    },
    userHiddenConversation: {
      // [PASS-2 N-03] Baris nyata selalu punya tokenEpoch + expiresAt (gate
      // `requireFresh` menolak baris tanpa keduanya).
      findFirst: async () => (opts.member
        ? { id: 'row', tokenEpoch: 0, expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) }
        : null),
      findMany: async () => [],
    },
  };
  prisma.$transaction = async (arg: unknown) =>
    typeof arg === 'function'
      ? (arg as (tx: unknown) => unknown)(prisma)
      : Promise.all(arg as Promise<unknown>[]);

  const built = makeCtx(prisma);
  return { ...built, creates: () => creates };
}

test('F-02: group:fulfilled_key dari non-anggota tanpa token admin ditolak', async () => {
  const { ctx, sent, creates } = makeGroupWriteCtx({ member: false });
  await handleKeySync(ctx, 'u-attacker', 'd1', {
    event: 'group:fulfilled_key',
    msgId: 'evt-4',
    data: { requesterId: 'u-victim', conversationId: 'c1', encryptedKey: 'opaque' },
  });

  assert.equal(creates(), 0, 'tidak ada baris SYSTEM yang boleh ditulis');
  assert.equal(
    sent.filter((c) => (c.data as { event?: string }).event === 'session:new_key').length,
    0,
    'amplop tidak boleh direlay'
  );
});

test('F-02: pembuat grup (admin capability token) tetap bisa distribusi kunci pertama', async () => {
  const { ctx, sent, creates } = makeGroupWriteCtx({ member: false, adminToken: 'admin-token' });
  await handleKeySync(ctx, 'u-creator', 'd1', {
    event: 'group:fulfilled_key',
    msgId: 'evt-5',
    data: {
      requesterId: 'u-member',
      conversationId: 'c1',
      encryptedKey: 'opaque',
      adminCapabilityToken: 'admin-token',
    },
  });

  assert.equal(creates(), 1);
  assert.equal(
    sent.filter((c) => (c.data as { event?: string }).event === 'session:new_key').length,
    1
  );
});

test('F-02: anggota grup boleh menulis envelove kunci', async () => {
  const { ctx, creates } = makeGroupWriteCtx({ member: true });
  await handleKeySync(ctx, 'u-member', 'd1', {
    event: 'group:fulfilled_key',
    msgId: 'evt-6',
    data: { requesterId: 'u-other', conversationId: 'c1', encryptedKey: 'opaque' },
  });
  assert.equal(creates(), 1);
});

// ============================================================================
// F-11 — session:fulfill_response tidak boleh menyemprot id sembarang
// ============================================================================

test('REG-2: session:fulfill_response 1:1 direlay bila requester punya session key', async () => {
  const { ctx, sent } = makeCtx({
    userHiddenConversation: { findMany: async () => [], findFirst: async () => null },
    receiptBatch: { findMany: async () => [] },
    // Session keys exist for BOTH sides of the 1:1: the fulfiller and the
    // requester are each checked separately.
    sessionKey: {
      findMany: async (args: { where: { device?: { userId?: { in?: string[] } } } }) =>
        (args.where.device?.userId?.in ?? []).map((userId) => ({ device: { userId } })),
    },
  });
  await handleKeySync(ctx, 'u-b', 'd1', {
    event: 'session:fulfill_response',
    msgId: 'evt-8',
    data: {
      requesterId: 'u-a',
      conversationId: 'c1',
      sessionId: 's1',
      encryptedKey: 'opaque',
    },
  });

  const relayed = sent.filter((c) => (c.data as { event?: string }).event === 'session:new_key');
  assert.equal(relayed.length, 1, 'pemulihan kunci sesi 1:1 tidak boleh ditolak hening');
  assert.equal(relayed[0]!.target, 'u-a');
});

test('F-11: session:fulfill_response ke non-peer ditolak', async () => {
  const { ctx, sent } = makeCtx({
    userHiddenConversation: { findMany: async () => [], findFirst: async () => null },
    receiptBatch: { findMany: async () => [] },
    sessionKey: { findMany: async () => [] },
  });
  await handleKeySync(ctx, 'u1', 'd1', {
    event: 'session:fulfill_response',
    msgId: 'evt-7',
    data: {
      requesterId: 'u-stranger',
      conversationId: 'c1',
      sessionId: 's1',
      encryptedKey: 'opaque',
    },
  });

  assert.equal(
    sent.filter((c) => (c.data as { event?: string }).event === 'session:new_key').length,
    0
  );
});
