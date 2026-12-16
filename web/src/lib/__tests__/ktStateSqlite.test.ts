// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { kvRows, authState } = vi.hoisted(() => ({
  kvRows: new Map<string, unknown>(),
  authState: { userId: 'user-kt-sqlite' as string | undefined },
}));

const kv = {
  get: async <T,>(key: string) => kvRows.get(key) as T | undefined,
  put: async (item: { key: string; value: unknown }) => {
    kvRows.set(item.key, item.value);
  },
  delete: async (key: string) => {
    kvRows.delete(key);
  },
  clear: async () => {
    kvRows.clear();
  },
  keys: async () => [...kvRows.keys()],
};

vi.mock('../storage/sqliteMessages', () => ({
  openSqliteKvStore: async () => kv,
}));

vi.mock('../keychainDb', () => ({
  AT_REST_PREFIX: 'ENC1:',
  deriveKtSearchIndexKey: async () => new Uint8Array(32).fill(1),
  encryptValueAtRest: async (value: string) => `ENC1:${value}`,
  decryptValueAtRest: async (value: string) =>
    value.startsWith('ENC1:') ? value.slice('ENC1:'.length) : value,
}));

vi.mock('@lib/sodiumInitializer', () => ({
  getSodium: async () => ({
    crypto_generichash: () => new Uint8Array(32).fill(9),
  }),
}));

vi.mock('@store/auth', () => ({
  useAuthStore: {
    getState: () => ({ user: authState.userId ? { id: authState.userId } : null }),
  },
}));

const { loadKtStates, saveKtState } = await import('../ktMonitoring');
const { loadKtConfigPin, saveKtConfigPin } = await import('../ktConfigPin');
const {
  loadStoredAnchor,
  resetKtGossipForTests,
  storeAnchor,
} = await import('../ktGossip');

function resetRows(): void {
  kvRows.clear();
}

const installPin = {
  abiVersion: 2 as const,
  mode: 1,
  signatureKey: 'a'.repeat(3904),
  auditorKeys: [],
};

describe('state KT di KvStore SQLite', () => {
  beforeEach(() => {
    resetRows();
    authState.userId = 'user-kt-sqlite';
    resetKtGossipForTests();
  });

  it('monitoring: save/load reads SQLite rows, not Dexie', async () => {
    const searchKey = Uint8Array.from([1, 2, 3]);
    await saveKtState({ searchKey, keyVersion: 7, treeSize: 123 });

    expect([...kvRows.keys()].some((key) => key.startsWith('kt:mon:'))).toBe(true);
    const states = await loadKtStates();
    expect(states).toHaveLength(1);
    expect(states[0]?.searchKey).toEqual(searchKey);
    expect(states[0]?.keyVersion).toBe(7);
    expect(states[0]?.treeSize).toBe(123);
  });

  it('config pin: save/load use a per-account prefix in SQLite', async () => {
    await saveKtConfigPin(installPin);

    expect(kvRows.has('kt:config:kt-config:user-kt-sqlite')).toBe(true);
    const loaded = await loadKtConfigPin();
    expect(loaded).toEqual(installPin);
  });

  it('gossip: the anchor persists in SQLite without touching Dexie', async () => {
    const anchor = { root: 'a'.repeat(64), treeSize: 42 };
    await storeAnchor(anchor);

    expect(kvRows.has('kt:gossip:peers')).toBe(true);
    expect(await loadStoredAnchor()).toEqual(anchor);
  });
});
