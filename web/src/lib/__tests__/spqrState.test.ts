// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

interface Row {
  key: string;
  value: unknown;
}

const rows = new Map<string, Row>();
let putCount = 0;

vi.mock('@lib/storage/sqliteMessages', () => ({
  openSqliteKvStore: async () => ({
    get: async (key: string) => rows.get(key)?.value,
    put: async (row: Row) => {
      putCount += 1;
      rows.set(row.key, row);
    },
    delete: async (key: string) => {
      rows.delete(key);
    },
    deleteByPrefix: async (prefix: string) => {
      for (const key of rows.keys()) if (key.startsWith(prefix)) rows.delete(key);
    },
    clear: async () => rows.clear(),
    keys: async () => [...rows.keys()],
  }),
}));

vi.mock('@lib/keychainDb', () => ({
  encryptValueAtRest: vi.fn(async (value: string) =>
    'ENC1:' + Buffer.from(value, 'utf8').toString('base64')
  ),
  decryptValueAtRest: vi.fn(async (stored: string) =>
    stored.startsWith('ENC1:') ? Buffer.from(stored.slice(5), 'base64').toString('utf8') : null
  ),
}));

const {
  SPQR_MAX_STATE_BYTES,
  SPQR_STATE_ARCHIVE_SLOTS,
  SPQR_STATE_KEY_PREFIX,
  SPQR_STATE_WRITE_DEBOUNCE_MS,
  SpqrStateError,
  clearSpqrStates,
  deleteSpqrState,
  discardPendingSpqrState,
  flushSpqrState,
  loadArchivedSpqrStates,
  loadSpqrState,
  rotateSpqrStateForNewSession,
  saveSpqrState,
} = await import('../spqrState');

const SESSION = 'conv-1';
const stateBytes = (fill: number, length = 64) => new Uint8Array(length).fill(fill);

beforeEach(() => {
  vi.useFakeTimers();
  rows.clear();
  putCount = 0;
  discardPendingSpqrState();
});

afterEach(() => {
  discardPendingSpqrState();
  vi.useRealTimers();
});

describe('saveSpqrState / loadSpqrState', () => {
  it('writes after debounce, sealed, and can be read back whole', async () => {
    await saveSpqrState({ sessionId: SESSION, state: stateBytes(7), now: 1000 });
    expect(putCount).toBe(0);

    await vi.advanceTimersByTimeAsync(SPQR_STATE_WRITE_DEBOUNCE_MS);
    expect(putCount).toBe(1);

    const row = rows.get(`${SPQR_STATE_KEY_PREFIX}${SESSION}`)!;
    expect(row).toBeDefined();
    expect(String(row.value).startsWith('ENC1:')).toBe(true);
    expect(String(row.value)).not.toContain('BwcHBwc');

    const loaded = await loadSpqrState(SESSION);
    expect(loaded?.sessionId).toBe(SESSION);
    expect(loaded?.state).toEqual(stateBytes(7));
    expect(loaded?.advanced).toBe(true);
  });

  it('several saves in one window = ONE write (last state wins)', async () => {
    await saveSpqrState({ sessionId: SESSION, state: stateBytes(1) });
    await saveSpqrState({ sessionId: SESSION, state: stateBytes(2) });
    await saveSpqrState({ sessionId: SESSION, state: stateBytes(3) });

    await vi.advanceTimersByTimeAsync(SPQR_STATE_WRITE_DEBOUNCE_MS);
    expect(putCount).toBe(1);
    expect((await loadSpqrState(SESSION))?.state).toEqual(stateBytes(3));
  });

  it('flush forces a write before the debounce ends', async () => {
    await saveSpqrState({ sessionId: SESSION, state: stateBytes(9) });
    await flushSpqrState(SESSION);
    expect(putCount).toBe(1);
    expect((await loadSpqrState(SESSION))?.state).toEqual(stateBytes(9));

    await vi.advanceTimersByTimeAsync(SPQR_STATE_WRITE_DEBOUNCE_MS);
    expect(putCount).toBe(1);
  });

  it('an over-limit state is rejected BEFORE entering the queue', async () => {
    await expect(
      saveSpqrState({
        sessionId: SESSION,
        state: new Uint8Array(SPQR_MAX_STATE_BYTES + 1),
      })
    ).rejects.toThrow(SpqrStateError);

    await vi.advanceTimersByTimeAsync(SPQR_STATE_WRITE_DEBOUNCE_MS);
    expect(putCount).toBe(0);
  });

  it('empty sessionId is rejected (this value is part of the row key)', async () => {
    await expect(saveSpqrState({ sessionId: '', state: stateBytes(1) })).rejects.toThrow(
      SpqrStateError
    );
  });

  it('corrupt / unopenable state = undefined, not an "empty state"', async () => {
    rows.set(`${SPQR_STATE_KEY_PREFIX}${SESSION}`, { key: 'x', value: 'not-ENC1' });
    expect(await loadSpqrState(SESSION)).toBeUndefined();

    rows.set(`${SPQR_STATE_KEY_PREFIX}${SESSION}`, { key: 'x', value: 'ENC1:' + Buffer.from('{"v":"v9","s":"AA=="}').toString('base64') });
    expect(await loadSpqrState(SESSION)).toBeUndefined();

    rows.set(`${SPQR_STATE_KEY_PREFIX}${SESSION}`, { key: 'x', value: 'ENC1:' + Buffer.from('{"v":"v2","s":""}').toString('base64') });
    expect(await loadSpqrState(SESSION)).toBeUndefined();
  });

  it('session without state = undefined', async () => {
    expect(await loadSpqrState('not-yet')).toBeUndefined();
  });
});

describe('delete state', () => {
  it('deleteSpqrState cancels the pending write for that session', async () => {
    await saveSpqrState({ sessionId: SESSION, state: stateBytes(4) });
    await deleteSpqrState(SESSION);
    await vi.advanceTimersByTimeAsync(SPQR_STATE_WRITE_DEBOUNCE_MS);

    expect(putCount).toBe(0);
    expect(await loadSpqrState(SESSION)).toBeUndefined();
  });

  it('clearSpqrStates only deletes braid-prefixed rows', async () => {
    rows.set('nyx_peer_identity_v1', { key: 'nyx_peer_identity_v1', value: 'ENC1:lain' });
    await saveSpqrState({ sessionId: 'a', state: stateBytes(1) });
    await saveSpqrState({ sessionId: 'b', state: stateBytes(2) });
    await flushSpqrState();

    await clearSpqrStates();

    expect(await loadSpqrState('a')).toBeUndefined();
    expect(await loadSpqrState('b')).toBeUndefined();
    expect(rows.has('nyx_peer_identity_v1')).toBe(true);
  });
});

describe('braid era archive (N5-01)', () => {
  it('rotate moves the active state to the archive and empties the active row', async () => {
    await saveSpqrState({ sessionId: SESSION, state: stateBytes(1), advanced: true });
    await flushSpqrState(SESSION);

    await rotateSpqrStateForNewSession(SESSION);

    expect(await loadSpqrState(SESSION)).toBeUndefined();
    const archived = await loadArchivedSpqrStates(SESSION);
    expect(archived).toHaveLength(1);
    expect(archived[0]?.state).toEqual(stateBytes(1));
  });

  it('rotate flushes writes still waiting for debounce', async () => {
    await saveSpqrState({ sessionId: SESSION, state: stateBytes(5), advanced: true });
    await rotateSpqrStateForNewSession(SESSION);

    expect((await loadArchivedSpqrStates(SESSION))[0]?.state).toEqual(stateBytes(5));
  });

  it('FIFO: newest era in slot 0 and the archive count is limited', async () => {
    for (let era = 0; era <= SPQR_STATE_ARCHIVE_SLOTS; era++) {
      await saveSpqrState({ sessionId: SESSION, state: stateBytes(era), advanced: true });
      await flushSpqrState(SESSION);
      await rotateSpqrStateForNewSession(SESSION);
    }

    const archived = await loadArchivedSpqrStates(SESSION);
    expect(archived).toHaveLength(SPQR_STATE_ARCHIVE_SLOTS);
    expect(archived.map((record) => record.state[0])).toEqual([
      SPQR_STATE_ARCHIVE_SLOTS,
      SPQR_STATE_ARCHIVE_SLOTS - 1,
      SPQR_STATE_ARCHIVE_SLOTS - 2,
    ]);
  });

  it('archive is sealed and contains no plaintext state', async () => {
    await saveSpqrState({ sessionId: SESSION, state: stateBytes(7), advanced: true });
    await flushSpqrState(SESSION);
    await rotateSpqrStateForNewSession(SESSION);

    const row = rows.get(`${SPQR_STATE_KEY_PREFIX}${SESSION}#era_0`);
    expect(row).toBeDefined();
    expect(String(row!.value).startsWith('ENC1:')).toBe(true);
    expect(String(row!.value)).not.toContain(Buffer.from(stateBytes(7)).toString('base64').slice(0, 12));
  });

  it('rotate without an active state does not create an empty archive', async () => {
    await rotateSpqrStateForNewSession('session-new');
    expect(await loadArchivedSpqrStates('session-new')).toEqual([]);
  });

  it('clearSpqrStates also deletes the era archive', async () => {
    await saveSpqrState({ sessionId: SESSION, state: stateBytes(3), advanced: true });
    await flushSpqrState(SESSION);
    await rotateSpqrStateForNewSession(SESSION);
    expect(await loadArchivedSpqrStates(SESSION)).toHaveLength(1);

    await clearSpqrStates();

    expect(await loadArchivedSpqrStates(SESSION)).toEqual([]);
    expect(await loadSpqrState(SESSION)).toBeUndefined();
  });

  it('rotating to a new era without traffic does not shift the archive', async () => {
    await saveSpqrState({ sessionId: SESSION, state: stateBytes(1), advanced: true });
    await flushSpqrState(SESSION);
    await rotateSpqrStateForNewSession(SESSION);

    await saveSpqrState({
      sessionId: SESSION,
      state: stateBytes(2),
      advanced: false,
    });
    await flushSpqrState(SESSION);
    await rotateSpqrStateForNewSession(SESSION);

    const archived = await loadArchivedSpqrStates(SESSION);
    expect(archived).toHaveLength(1);
    expect(archived[0]?.state).toEqual(stateBytes(1));
    expect(await loadSpqrState(SESSION)).toBeUndefined();
  });

  it('rotate after the era advanced still shifts the archive', async () => {
    await saveSpqrState({ sessionId: SESSION, state: stateBytes(1), advanced: true });
    await flushSpqrState(SESSION);
    await rotateSpqrStateForNewSession(SESSION);

    await saveSpqrState({ sessionId: SESSION, state: stateBytes(2), advanced: true });
    await flushSpqrState(SESSION);
    await rotateSpqrStateForNewSession(SESSION);

    const archived = await loadArchivedSpqrStates(SESSION);
    expect(archived.map((record) => record.state[0])).toEqual([2, 1]);
    expect(archived.every((record) => record.advanced)).toBe(true);
  });

  it('save without a flag is treated as advanced: the old era is still archived', async () => {
    await saveSpqrState({ sessionId: SESSION, state: stateBytes(1) });
    await flushSpqrState(SESSION);
    await rotateSpqrStateForNewSession(SESSION);

    expect((await loadArchivedSpqrStates(SESSION)).map((record) => record.state[0])).toEqual([1]);
  });

  it('an explicit false flag beats the conservative default', async () => {
    await saveSpqrState({ sessionId: SESSION, state: stateBytes(1), advanced: true });
    await flushSpqrState(SESSION);
    await rotateSpqrStateForNewSession(SESSION);

    await saveSpqrState({
      sessionId: SESSION,
      state: stateBytes(2),
      advanced: false,
    });
    await flushSpqrState(SESSION);
    expect((await loadSpqrState(SESSION))?.advanced).toBe(false);
    await rotateSpqrStateForNewSession(SESSION);

    expect((await loadArchivedSpqrStates(SESSION)).map((record) => record.state[0])).toEqual([1]);
  });
});
