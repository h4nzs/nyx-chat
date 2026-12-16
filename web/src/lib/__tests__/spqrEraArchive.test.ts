// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

interface Row {
  key: string;
  value: unknown;
}

const rows = new Map<string, Row>();

vi.mock('@lib/storage/sqliteMessages', () => ({
  openSqliteKvStore: async () => ({
    get: async (key: string) => rows.get(key)?.value,
    put: async (row: Row) => {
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
  encryptValueAtRest: async (value: string) =>
    'ENC1:' + Buffer.from(value, 'utf8').toString('base64'),
  decryptValueAtRest: async (stored: string) =>
    stored.startsWith('ENC1:') ? Buffer.from(stored.slice(5), 'base64').toString('utf8') : null,
}));

import {
  SPQR_STATE_ARCHIVE_SLOTS,
  discardPendingSpqrState,
  flushSpqrState,
  loadArchivedSpqrStates,
  loadSpqrState,
  rotateSpqrStateForNewSession,
  saveSpqrState,
} from '../spqrState';
import { initSpqrSession, spqrRecvStep, spqrSendStep } from '../spqrSession';
import { instantiateSpqrRatchet, type SpqrRatchet } from '../spqrRatchet';

const WASM_PATH = resolve(process.cwd(), '../packages/spqr-wasm/dist/spqr.wasm');
const HAS_WASM = existsSync(WASM_PATH);
const SESSION = 'conv-two-era';

if (!HAS_WASM) {
  describe('spqr.wasm artifact (era archive)', () => {
    it('dist/spqr.wasm must exist — run the spqr-wasm build', () => {
      expect(HAS_WASM).toBe(true);
    });
  });
}

const withSkip = HAS_WASM ? describe : describe.skip;

function seededRandomBytes(seed: number): (length: number) => Uint8Array {
  let state = seed >>> 0 || 0x12345678;
  return (length: number) =>
    Uint8Array.from({ length }, () => {
      state ^= state << 13;
      state >>>= 0;
      state ^= state >>> 17;
      state ^= state << 5;
      state >>>= 0;
      return state & 0xff;
    });
}

interface Era {
  ratchet: SpqrRatchet;
  alice: Uint8Array;
  bob: Uint8Array;
}

function makeEra(authFill: number, aliceSeed: number, bobSeed: number): Era {
  const ratchet = instantiateSpqrRatchet(new Uint8Array(readFileSync(WASM_PATH)), {
    randomBytes: seededRandomBytes(aliceSeed),
  });
  const bobRatchet = instantiateSpqrRatchet(new Uint8Array(readFileSync(WASM_PATH)), {
    randomBytes: seededRandomBytes(bobSeed),
  });
  const authKey = new Uint8Array(32).fill(authFill);
  return {
    ratchet,
    alice: initSpqrSession(ratchet, { authKey, direction: 'A2B' }),
    bob: initSpqrSession(bobRatchet, { authKey, direction: 'B2A' }),
  };
}

beforeEach(() => {
  rows.clear();
  discardPendingSpqrState();
});

afterEach(() => {
  discardPendingSpqrState();
});

withSkip('SPQR braid era archive (two X3DH sessions)', () => {
  it('an old-era frame is rejected by the active state, but opens from the era archive', async () => {
    const era1 = makeEra(0x11, 0xa1, 0xb1);
    const send1 = spqrSendStep(era1.ratchet, era1.alice);

    await saveSpqrState({ sessionId: SESSION, state: era1.bob });
    await flushSpqrState(SESSION);

    await rotateSpqrStateForNewSession(SESSION);

    const era2 = makeEra(0x22, 0xa2, 0xb2);
    await saveSpqrState({ sessionId: SESSION, state: era2.bob });
    await flushSpqrState(SESSION);

    const active = await loadSpqrState(SESSION);
    expect(active?.state).toEqual(era2.bob);

    let wrongEraKey: Uint8Array | null = null;
    try {
      wrongEraKey = spqrRecvStep(era1.ratchet, { state: active!.state, frames: send1.frames }).key;
    } catch {
      wrongEraKey = null;
    }
    if (wrongEraKey) {
      expect(Array.from(wrongEraKey)).not.toEqual(Array.from(send1.key));
    } else {
      expect(wrongEraKey).toBeNull();
    }

    const archived = await loadArchivedSpqrStates(SESSION);
    expect(archived).toHaveLength(1);
    expect(archived[0]?.state).toEqual(era1.bob);

    const recv1 = spqrRecvStep(era1.ratchet, { state: archived[0]!.state, frames: send1.frames });
    expect(recv1.key).not.toBeNull();
    expect(Array.from(recv1.key!)).toEqual(Array.from(send1.key));

    expect((await loadSpqrState(SESSION))?.state).toEqual(era2.bob);
  });

  it('archive is FIFO-limited: only the last three eras, newest first', async () => {
    const states: Uint8Array[] = [];
    for (let era = 0; era <= SPQR_STATE_ARCHIVE_SLOTS; era++) {
      const state = new Uint8Array(64).fill(era);
      states.push(state);
      await saveSpqrState({ sessionId: SESSION, state });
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
    expect(archived[0]?.state).toEqual(states[SPQR_STATE_ARCHIVE_SLOTS]);
  });

  it('a new era without traffic does not shift the archive (advanced: false)', async () => {
    const era1 = makeEra(0x11, 0xa1, 0xb1);
    await saveSpqrState({ sessionId: SESSION, state: era1.bob, advanced: true });
    await flushSpqrState(SESSION);
    await rotateSpqrStateForNewSession(SESSION);

    const era2 = makeEra(0x22, 0xa2, 0xb2);
    await saveSpqrState({ sessionId: SESSION, state: era2.bob, advanced: false });
    await flushSpqrState(SESSION);
    await rotateSpqrStateForNewSession(SESSION);

    const archived = await loadArchivedSpqrStates(SESSION);
    expect(archived).toHaveLength(1);
    expect(archived[0]?.state).toEqual(era1.bob);
  });
});
