// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * Burner Chat regression (2026-10-18).
 *
 * Reported symptoms:
 *  1. A guest could not send: Enter/click did nothing at all.
 *  2. The host pressed destroy and the guest saw nothing; a guest page refresh
 *     still showed a room that should already be dead (flaky).
 *
 * The server contract locked here:
 *  • `burner:join` MUST answer an ACK carrying the room status — a guest that
 *    joins after destroy must know without waiting for a realtime event.
 *  • `burner:send`/`burner:reply` in a terminated room MUST answer an error ACK
 *    (`ROOM_TERMINATED`), not silence. Without an answer the client can only
 *    time out and the UI looks broken.
 *  • The sender is `sAdd`ed back to the room (self-heal membership) —
 *    `handleDisconnect` sweeps every `burner:room:*`, so without this a destroy
 *    after one reconnect never reaches the guest.
 *  • `burner:destroy` stores the status BEFORE broadcasting, broadcasts
 *    `burner:terminated` to every member, deletes the room set, and ACKs the host.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { TransportOpCode } from '@nyx/shared';
import { handleKeySync, type RealtimeContext } from '../src/network/realtimeHandlers.js';
import { sealIdentity } from '../src/utils/redisIdentity.js';
import {
  burnerHostKey,
  burnerTerminatedKey,
  encodeBurnerHost,
  isValidBurnerRoomId,
  toBurnerHostStatus,
} from '../src/utils/burnerRooms.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const readSrc = (p: string) => readFileSync(path.join(here, p), 'utf8');

const ROOM = 'burner_a1b2c3';
const HOST_DEVICE = 'hdev';
const HOST_PQ_PK = 'pq-pk-b64';

interface FakeState {
  keys: Map<string, string>;
  sets: Map<string, Set<string>>;
  acks: { target: string; data: { msgId?: string; data?: Record<string, unknown> } }[];
  relays: { target: string; event: string; data: Record<string, unknown>; device?: string }[];
}

/** [PASS-16] Bundle host ditulis `POST /api/burner/rooms`; tes menyemainya langsung. */
async function seedHost(
  state: FakeState,
  userId = 'host_1',
  room = ROOM,
): Promise<void> {
  state.keys.set(
    burnerHostKey(room),
    await encodeBurnerHost({
      userId,
      deviceId: HOST_DEVICE,
      pqPk: HOST_PQ_PK,
    }),
  );
}

function makeCtx(state: FakeState = { keys: new Map(), sets: new Map(), acks: [], relays: [] }) {
  const ctx: RealtimeContext = {
    sendToUser: async () => {},
    sendToDevice: async () => {},
    // One multicast frame reaches every listed user; record it per recipient so
    // assertions stay the same as with the old per-member publishes.
    broadcastToUsers: async (userIds: string[], _opCode: TransportOpCode, payload: unknown) => {
      const json = payload as { event?: string; data?: Record<string, unknown> };
      for (const target of userIds) {
        state.relays.push({ target, event: String(json.event), data: json.data ?? {} });
      }
    },
    sendJsonToUser: async (target: string, opCode: TransportOpCode, payload: unknown, _allDevices?: boolean, device?: string) => {
      if (opCode === TransportOpCode.ACK) {
        state.acks.push({ target, data: payload as { msgId?: string; data?: Record<string, unknown> } });
        return;
      }
      const json = payload as { event?: string; data?: Record<string, unknown> };
      state.relays.push({
        target,
        event: String(json.event),
        data: json.data ?? {},
        ...(typeof device === 'string' ? { device } : {}),
      });
    },
    checkRateLimit: async () => true,
    isActiveDeviceAllowed: async () => true,
    prisma: new Proxy({}, { get: () => new Proxy({}, { get: () => async () => ({}) }) }) as unknown as RealtimeContext['prisma'],
    redisClient: new Proxy({}, {
      get: (_t, method: string) => {
        if (method === 'exists') return async (key: string) => (state.keys.has(key) ? 1 : 0);
        if (method === 'set') return async (key: string, value: string) => { state.keys.set(key, value); return 'OK'; };
        if (method === 'get') return async (key: string) => state.keys.get(key) ?? null;
        if (method === 'del') return async (key: string) => (state.keys.delete(key) ? 1 : 0);
        return async () => undefined;
      },
    }) as unknown as RealtimeContext['redisClient'],
    pubClient: new Proxy({}, {
      get: (_t, method: string) => {
        if (method === 'sAdd') return async (key: string, member: string) => {
          const set = state.sets.get(key) ?? new Set<string>();
          const sizeBefore = set.size;
          set.add(member);
          state.sets.set(key, set);
          return set.size - sizeBefore;
        };
        if (method === 'sMembers') return async (key: string) => Array.from(state.sets.get(key) ?? []);
        if (method === 'sRem') return async (key: string, member: string) => {
          const set = state.sets.get(key);
          if (!set) return 0;
          return set.delete(member) ? 1 : 0;
        };
        if (method === 'del') return async (key: string) => (state.sets.delete(key) ? 1 : 0);
        return async () => undefined;
      },
    }) as unknown as RealtimeContext['pubClient'],
  };
  return { ctx, state };
}

function ackData(state: FakeState, msgId: string): Record<string, unknown> {
  const ack = state.acks.find((a) => a.data.msgId === msgId);
  assert.ok(ack, `ACK untuk ${msgId} harus terkirim`);
  return ack!.data.data ?? {};
}

test('isValidBurnerRoomId: hanya bentuk room yang dibuat klien yang diterima', () => {
  assert.equal(isValidBurnerRoomId('burner_0123456789abcdef'), true);
  assert.equal(isValidBurnerRoomId(ROOM), true);
  // Fail-closed: bukan tempat memanggil key Redis sembarang.
  assert.equal(isValidBurnerRoomId('burner_'), false);
  assert.equal(isValidBurnerRoomId('burner_room'), true);
  assert.equal(isValidBurnerRoomId('burner_abc:def'), false);
  assert.equal(isValidBurnerRoomId('online_users'), false);
  assert.equal(isValidBurnerRoomId('burner_' + 'a'.repeat(65)), false);
  assert.equal(isValidBurnerRoomId(undefined), false);
  assert.equal(isValidBurnerRoomId(42), false);
});

test('status host membawa userId dari bundle server (bukan dari link/payload)', () => {
  assert.deepEqual(
    toBurnerHostStatus({ userId: 'host_1', deviceId: HOST_DEVICE, pqPk: HOST_PQ_PK }),
    { userId: 'host_1', deviceId: HOST_DEVICE, pqPk: HOST_PQ_PK },
  );
  assert.equal(toBurnerHostStatus(null), null);
});

test('route status di-mount di app (/api/burner) dan memakai key terminated yang sama dengan handler', () => {
  const app = readSrc('../src/app.ts');
  assert.match(app, /app\.use\("\/api\/burner", burnerRouter\)/);
  assert.equal(burnerTerminatedKey(ROOM), `burner:terminated:${ROOM}`);
});

test('burner:join di room TERMINATED → ACK terminated tanpa mendaftarkan anggota', async () => {
  const { ctx, state } = makeCtx();
  await ctx.redisClient.set(burnerTerminatedKey(ROOM), '1');

  await handleKeySync(ctx, 'guest_1', 'dev_1', { event: 'burner:join', msgId: 'j1', data: { roomId: ROOM } });

  const data = ackData(state, 'j1');
  assert.equal(data.ok, true);
  assert.equal(data.terminated, true);
  assert.equal(state.sets.get(`burner:room:${ROOM}`)?.size ?? 0, 0, 'room mati tidak boleh diisi lagi');
});

test('burner:join di room HIDUP → ACK terminated:false dan anggota terdaftar (ter-seal)', async () => {
  const { ctx, state } = makeCtx();
  await handleKeySync(ctx, 'guest_2', 'dev_2', { event: 'burner:join', msgId: 'j2', data: { roomId: ROOM } });

  const data = ackData(state, 'j2');
  assert.equal(data.terminated, false);

  const members = state.sets.get(`burner:room:${ROOM}`);
  assert.equal(members?.size, 1);
  assert.equal(members!.has('guest_2'), false, 'member harus ter-seal, bukan userId mentah');
  assert.equal(members!.has(await sealIdentity('guest_2')), true);
});

test('burner:send di room TERMINATED → ACK {ok:false, ROOM_TERMINATED}, tidak meneruskan pesan ke host', async () => {
  const { ctx, state } = makeCtx();
  await ctx.redisClient.set(burnerTerminatedKey(ROOM), '1');

  await handleKeySync(ctx, 'guest_1', 'dev_1', {
    event: 'burner:send',
    msgId: 's1',
    data: { roomId: ROOM, hostUserId: 'host_1', targetDeviceId: 'hdev', ciphertext: 'ct' },
  });

  const data = ackData(state, 's1');
  assert.equal(data.ok, false);
  assert.equal(data.error, 'ROOM_TERMINATED');
  assert.equal(state.relays.length, 0);
});

test('burner:send di room hidup → pesan diteruskan ke host, pengirim di-self-heal ke room, ACK ok', async () => {
  const { ctx, state } = makeCtx();
  await seedHost(state);
  await handleKeySync(ctx, 'guest_1', 'dev_1', {
    event: 'burner:send',
    msgId: 's2',
    data: { roomId: ROOM, hostUserId: 'host_1', targetDeviceId: 'hdev', ciphertext: 'ct' },
  });

  assert.equal(state.relays.length, 1);
  assert.equal(state.relays[0]!.target, 'host_1');
  assert.equal(state.relays[0]!.event, 'burner:receive');
  assert.equal(state.relays[0]!.data.ciphertext, 'ct');
  assert.equal(state.sets.get(`burner:room:${ROOM}`)?.has(await sealIdentity('guest_1')), true);
  assert.equal(ackData(state, 's2').ok, true);
});

test('PASS-16: hostUserId/targetDeviceId dari payload guest DIABAIKAN (routing pakai bundle server)', async () => {
  const { ctx, state } = makeCtx();
  await seedHost(state);

  await handleKeySync(ctx, 'guest_9', 'dev_9', {
    event: 'burner:send',
    msgId: 's3',
    data: { roomId: ROOM, hostUserId: 'attacker_account', targetDeviceId: 'attacker_dev', ciphertext: 'ct' },
  });

  assert.equal(state.relays.length, 1);
  assert.equal(state.relays[0]!.target, 'host_1', 'tujuan harus host dari bundle, bukan payload');
  assert.equal(state.relays[0]!.device, HOST_DEVICE, 'perangkat harus perangkat host yang tercatat');
  assert.equal(ackData(state, 's3').ok, true);
});

test('PASS-16: room tanpa bundle host → ACK ROOM_UNKNOWN, ciphertext tidak diteruskan', async () => {
  const { ctx, state } = makeCtx();

  await handleKeySync(ctx, 'guest_1', 'dev_1', {
    event: 'burner:send',
    msgId: 's4',
    data: { roomId: ROOM, hostUserId: 'host_1', targetDeviceId: 'hdev', ciphertext: 'ct' },
  });

  assert.equal(ackData(state, 's4').error, 'ROOM_UNKNOWN');
  assert.equal(state.relays.length, 0);
  assert.equal(state.sets.has(`burner:room:${ROOM}`), false, 'room tak dikenal tidak boleh didaftari anggota');
});

test('burner:reply di room TERMINATED → ACK error (host tidak lagi menganggap terkirim)', async () => {
  const { ctx, state } = makeCtx();
  await ctx.redisClient.set(burnerTerminatedKey(ROOM), '1');

  await handleKeySync(ctx, 'host_1', 'hdev', {
    event: 'burner:reply',
    msgId: 'r1',
    data: { roomId: ROOM, ciphertext: 'ct' },
  });

  assert.equal(ackData(state, 'r1').error, 'ROOM_TERMINATED');
  assert.equal(state.relays.length, 0);
});

test('burner:destroy → status disimpan, semua anggota diberi burner:terminated, set dibersihkan, host dapat ACK notified', async () => {
  const { ctx, state } = makeCtx();
  const guestA = await sealIdentity('guest_a');
  const guestB = await sealIdentity('guest_b');
  state.sets.set(`burner:room:${ROOM}`, new Set([guestA, guestB]));
  // [PASS-16] The room is created through the API → the host row exists before destroy.
  await seedHost(state);

  await handleKeySync(ctx, 'host_1', 'hdev', { event: 'burner:destroy', msgId: 'd1', data: { roomId: ROOM } });

  assert.equal(state.keys.get(burnerTerminatedKey(ROOM)), '1');
  const terminatedTargets = state.relays.filter((r) => r.event === 'burner:terminated').map((r) => r.target).sort();
  assert.deepEqual(terminatedTargets, ['guest_a', 'guest_b']);
  assert.equal(state.sets.has(`burner:room:${ROOM}`), false, 'set room dibersihkan');

  const ack = ackData(state, 'd1');
  assert.equal(ack.ok, true);
  assert.equal(ack.notified, 2);
});

test('burner:destroy untuk room tanpa anggota tetap ACK (status tetap tersimpan untuk gerbang REST)', async () => {
  const { ctx, state } = makeCtx();
  await seedHost(state);
  await handleKeySync(ctx, 'host_1', 'hdev', { event: 'burner:destroy', msgId: 'd2', data: { roomId: ROOM } });

  assert.equal(state.keys.get(burnerTerminatedKey(ROOM)), '1');
  assert.equal(ackData(state, 'd2').notified, 0);
});

test('PASS-16: guest tidak bisa destroy room milik host', async () => {
  const { ctx, state } = makeCtx();
  await seedHost(state);
  state.sets.set(`burner:room:${ROOM}`, new Set([await sealIdentity('guest_a')]));

  await handleKeySync(ctx, 'guest_a', 'gdev', { event: 'burner:destroy', msgId: 'd3', data: { roomId: ROOM } });

  assert.equal(state.keys.get(burnerTerminatedKey(ROOM)), undefined, 'room tidak boleh ditandai terminated');
  assert.equal(state.relays.filter((r) => r.event === 'burner:terminated').length, 0);
  assert.equal(ackData(state, 'd3').error, 'NOT_HOST');
});

test('PASS-16: room tanpa baris host (dibuat klien lama) menolak destroy', async () => {
  const { ctx, state } = makeCtx();
  await handleKeySync(ctx, 'host_1', 'hdev', { event: 'burner:destroy', msgId: 'd4', data: { roomId: ROOM } });

  assert.equal(state.keys.get(burnerTerminatedKey(ROOM)), undefined);
  assert.equal(ackData(state, 'd4').error, 'NOT_HOST');
});
