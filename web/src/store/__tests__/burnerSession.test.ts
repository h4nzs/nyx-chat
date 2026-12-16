// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest';

const ROOM = 'burner_test1234';
const HASH = `#${ROOM}:host_1:hostdev:${encodeURIComponent('pqpk')}`;
const HOST_BUNDLE = { userId: 'host_1', deviceId: 'hostdev', pqPk: 'pqpk' };

const h = vi.hoisted(() => {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const sendEventCalls: { event: string; data: Record<string, unknown>; cb?: unknown }[] = [];
  const ack: { current: unknown } = { current: { ok: true } };

  const transport = {
    connected: true,
    on(event: string, fn: (...args: unknown[]) => void) {
      const set = listeners.get(event) ?? new Set();
      set.add(fn);
      listeners.set(event, set);
    },
    off(event: string, fn: (...args: unknown[]) => void) {
      listeners.get(event)?.delete(fn);
    },
    sendEvent(event: string, data: Record<string, unknown>, cb?: (err: unknown, res: unknown) => void) {
      sendEventCalls.push({ event, data, cb });
      if (cb) cb(null, ack.current);
    },
  };

  return {
    listeners,
    sendEventCalls,
    ack,
    transport,
    connectSocket: vi.fn(),
    api: vi.fn(),
    authState: {
      accessToken: 'guest-token' as string | null,
      user: { id: 'guest_1' } as { id: string } | null,
    },
    initGuest: vi.fn(),
    encrypt: vi.fn(),
  };
});

vi.mock('../../lib/transportClient', () => ({
  transportClient: h.transport,
  connectSocket: (...a: unknown[]) => h.connectSocket(...a),
}));
vi.mock('../../lib/api', () => ({
  api: (...a: unknown[]) => h.api(...a),
}));
vi.mock('../auth', () => ({
  useAuthStore: {
    getState: () => h.authState,
    setState: vi.fn(),
  },
}));
vi.mock('../../lib/crypto-worker-proxy', () => ({
  worker_burner_dr_init_guest: (...a: unknown[]) => h.initGuest(...a),
  worker_burner_dr_encrypt: (...a: unknown[]) => h.encrypt(...a),
  worker_burner_dr_decrypt: vi.fn(),
}));
vi.mock('../../utils/crypto', () => ({
  getSodiumLib: async () => ({
    from_base64: () => new Uint8Array([1, 2, 3]),
    to_base64: () => 'Y3Q',
    base64_variants: { URLSAFE_NO_PADDING: 1 },
  }),
}));
vi.mock('../../lib/burnerFileData', () => ({ extractBurnerFileData: () => ({}) }));

import { useBurnerStore, BURNER_TERMINATED_MESSAGE } from '../burner';

const DR_STATE = { RK: 'rk', CKs: 'cks', CKr: null, Ns: 0, Nr: 0, PN: 0 } as never;

function seedSession() {
  useBurnerStore.setState({
    hostUserId: 'host_1',
    hostDeviceId: 'hostdev',
    hostPqPk: 'pqpk',
    activeSessions: { [ROOM]: { drState: DR_STATE } },
    messages: [],
    isInitialized: true,
    error: null,
  } as never);
}

function lastBurnerEvent() {
  const call = [...h.sendEventCalls].reverse().find((c) => c.event.startsWith('burner:'));
  expect(call).toBeTruthy();
  return call!;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.sendEventCalls.length = 0;
  h.listeners.clear();
  localStorage.clear();
  h.transport.connected = true;
  h.authState.accessToken = 'guest-token';
  h.authState.user = { id: 'guest_1' };
  h.ack.current = { ok: true };

  h.encrypt.mockResolvedValue({
    state: DR_STATE,
    header: { kemPk: 'kempk', ct: 'ct', n: 0, pn: 0 },
    ciphertext: new Uint8Array([9, 9, 9]),
  });

  useBurnerStore.setState({
    activeSessions: {},
    messages: [],
    isInitialized: false,
    error: null,
    hostDeviceId: null,
    hostUserId: null,
  } as never);
});

describe('burner.sendMessage — results the UI can act on', () => {
  it('no active session → {ok:false, NO_SESSION}, sends nothing', async () => {
    const result = await useBurnerStore.getState().sendMessage('halo');
    expect(result).toEqual({ ok: false, error: 'NO_SESSION' });
    expect(h.sendEventCalls).toHaveLength(0);
  });

  it('transport not connected & guest token issuance fails → OFFLINE (message not encrypted)', async () => {
    seedSession();
    h.transport.connected = false;
    h.authState.accessToken = null;
    h.authState.user = null;
    h.api.mockRejectedValue(new Error('network down'));

    const result = await useBurnerStore.getState().sendMessage('halo');

    expect(result).toEqual({ ok: false, error: 'OFFLINE' });
    expect(h.encrypt).not.toHaveBeenCalled();
    expect(useBurnerStore.getState().messages).toHaveLength(0);
  });

  it('ack ok → message appears in the UI and result is {ok:true}', async () => {
    seedSession();
    h.ack.current = { ok: true };

    const result = await useBurnerStore.getState().sendMessage('halo');

    expect(result).toEqual({ ok: true });
    const sent = lastBurnerEvent();
    expect(sent.event).toBe('burner:send');
    expect(sent.data.roomId).toBe(ROOM);
    expect(sent.data.hostUserId).toBe('host_1');
    const messages = useBurnerStore.getState().messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]!.content).toBe('halo');
    expect(messages[0]!.senderId).toBe('guest');
  });

  it('ack ROOM_TERMINATED → {ok:false}, status terminated, local marker written', async () => {
    seedSession();
    h.ack.current = { ok: false, error: 'ROOM_TERMINATED' };

    const result = await useBurnerStore.getState().sendMessage('halo');

    expect(result).toEqual({ ok: false, error: 'ROOM_TERMINATED' });
    expect(useBurnerStore.getState().error).toBe(BURNER_TERMINATED_MESSAGE);
    expect(localStorage.getItem(`burned_${ROOM}`)).toBe('true');
    expect(useBurnerStore.getState().messages).toHaveLength(0);
  });

  it('ack other error → still {ok:false} with the reason (not silent)', async () => {
    seedSession();
    h.ack.current = { ok: false, error: 'INTERNAL_ERROR' };

    const result = await useBurnerStore.getState().sendMessage('halo');

    expect(result).toEqual({ ok: false, error: 'INTERNAL_ERROR' });
    expect(useBurnerStore.getState().messages).toHaveLength(0);
  });
});

describe('burner.initializeFromHash — gate for an already destroyed room', () => {
  it('the local burned_<roomId> marker rejects without touching network/crypto', async () => {
    localStorage.setItem(`burned_${ROOM}`, 'true');

    await useBurnerStore.getState().initializeFromHash(HASH);

    expect(useBurnerStore.getState().error).toBe(BURNER_TERMINATED_MESSAGE);
    expect(useBurnerStore.getState().isInitialized).toBe(true);
    expect(h.api).not.toHaveBeenCalled();
    expect(h.initGuest).not.toHaveBeenCalled();
    expect(useBurnerStore.getState().activeSessions[ROOM]).toBeUndefined();
  });

  it('server status terminated → rejects and writes the local marker', async () => {
    h.api.mockResolvedValue({ roomId: ROOM, terminated: true });

    await useBurnerStore.getState().initializeFromHash(HASH);

    expect(useBurnerStore.getState().error).toBe(BURNER_TERMINATED_MESSAGE);
    expect(localStorage.getItem(`burned_${ROOM}`)).toBe('true');
    expect(h.initGuest).not.toHaveBeenCalled();
  });

  it('server status alive → the guest session is really initialized', async () => {
    h.api.mockResolvedValue({ roomId: ROOM, terminated: false, host: HOST_BUNDLE });
    h.initGuest.mockResolvedValue({ state: DR_STATE });

    await useBurnerStore.getState().initializeFromHash(HASH);

    expect(useBurnerStore.getState().error).toBeNull();
    expect(useBurnerStore.getState().activeSessions[ROOM]).toBeTruthy();
    expect(useBurnerStore.getState().hostUserId).toBe('host_1');
  });

  it('userId in the link differs from the server bundle → rejected before initGuest', async () => {
    h.api.mockResolvedValue({
      roomId: ROOM,
      terminated: false,
      host: { ...HOST_BUNDLE, userId: 'victim_1' },
    });

    await useBurnerStore.getState().initializeFromHash(HASH);

    expect(useBurnerStore.getState().error).toBe('This burner link does not match the host session on the server.');
    expect(h.initGuest).not.toHaveBeenCalled();
  });

  it('a 5/6-part link (old format) is rejected before touching the network', async () => {
    const legacy5 = `${HASH}:clpk`;
    const legacy6 = `${HASH}:clpk:1`;

    await useBurnerStore.getState().initializeFromHash(legacy5);
    expect(useBurnerStore.getState().error).toBe('Invalid or expired burner link.');

    await useBurnerStore.getState().initializeFromHash(legacy6);
    expect(useBurnerStore.getState().error).toBe('Invalid or expired burner link.');
    expect(h.api).not.toHaveBeenCalled();
    expect(h.initGuest).not.toHaveBeenCalled();
  });

  it('host bundle on the server differs from the link → rejected before initGuest', async () => {
    h.api.mockResolvedValue({
      roomId: ROOM,
      terminated: false,
      host: { ...HOST_BUNDLE, deviceId: 'otherdev' },
    });

    await useBurnerStore.getState().initializeFromHash(HASH);

    expect(useBurnerStore.getState().error).toBe('This burner link does not match the host session on the server.');
    expect(h.initGuest).not.toHaveBeenCalled();
  });

  it('room without a host bundle on the server → rejected', async () => {
    h.api.mockResolvedValue({ roomId: ROOM, terminated: false, host: null });

    await useBurnerStore.getState().initializeFromHash(HASH);

    expect(useBurnerStore.getState().error).toBe('This burner link is no longer valid.');
    expect(h.initGuest).not.toHaveBeenCalled();
  });
});

describe('burner v2 (PQ-only) — the VITE_PQ_V2 gate is ignored', () => {
  it('PQ link → initGuest only accepts hostPqPk (no classic key)', async () => {
    h.api.mockResolvedValue({ roomId: ROOM, terminated: false, host: HOST_BUNDLE });
    h.initGuest.mockResolvedValue({ state: DR_STATE });

    await useBurnerStore.getState().initializeFromHash(HASH);

    const arg = h.initGuest.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
    expect(arg && 'hostPqPk' in arg).toBe(true);
    expect(arg && 'hostClassicalPk' in arg).toBe(false);
    expect(useBurnerStore.getState().activeSessions[ROOM]?.drState).toBe(DR_STATE);
  });

  it('PQ guest session → payload without classic key/version', async () => {
    useBurnerStore.setState({
      hostUserId: 'host_1',
      hostDeviceId: 'hostdev',
      activeSessions: { [ROOM]: { drState: DR_STATE } },
      messages: [],
      isInitialized: true,
      error: null,
    } as never);

    const result = await useBurnerStore.getState().sendMessage('halo');

    expect(result).toEqual({ ok: true });
    const sent = lastBurnerEvent();
    const inner = JSON.parse(sent.data.ciphertext as string);
    expect(inner.burnerVersion).toBeUndefined();
    expect(inner.guestClassicalPk).toBeUndefined();
  });
});
