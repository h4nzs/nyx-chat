// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  const rows = new Map<string, { id: string; blob: string }>();
  const kv = {
    get: async (key: string) => rows.get(key),
    put: async (item: { key: string; value: { id: string; blob: string } }) => {
      rows.set(item.key, item.value);
    },
    delete: async (key: string) => {
      rows.delete(key);
    },
    clear: async () => {
      rows.clear();
    },
    keys: async () => [...rows.keys()],
    deleteByPrefix: async (prefix: string) => {
      for (const key of rows.keys()) if (key.startsWith(prefix)) rows.delete(key);
    },
  };
  return { rows, kv, userId: undefined as string | undefined };
});

vi.mock('../storage/sqliteMessages', () => ({
  openSqliteKvStore: async () => state.kv,
}));

vi.mock('@store/auth', () => ({
  useAuthStore: {
    getState: () => ({ user: state.userId ? { id: state.userId } : null }),
  },
}));

vi.mock('../keychainDb', () => ({
  encryptValueAtRest: async (value: string) => `ENC1:${value}`,
  decryptValueAtRest: async (value: string) =>
    value.startsWith('ENC1:') ? value.slice('ENC1:'.length) : value,
}));

import { KT_CONFIG_PREFIX } from '../storage/ktKv';
import {
  KT_CONFIG_ROW_ID,
  clearKtConfigPin,
  ktConfigPinRowId,
  loadKtConfigPin,
  resolveKtConfigPin,
  saveKtConfigPin,
  type KtConfigPin,
} from '../ktConfigPin';

const storedKey = (id: string) => `${KT_CONFIG_PREFIX}${id}`;

const pinFor = (mode: number): KtConfigPin => ({
  abiVersion: 2,
  mode,
  signatureKey: 'a'.repeat(3904),
  auditorKeys: [],
});

describe('per-account KT config pin', () => {
  beforeEach(() => {
    state.rows.clear();
    state.userId = undefined;
  });

  it('PK includes the account id, not a global row', () => {
    expect(ktConfigPinRowId('user-a')).toBe(`${KT_CONFIG_ROW_ID}:user-a`);
    expect(ktConfigPinRowId('user-a')).not.toBe(ktConfigPinRowId('user-b'));
  });

  it('pin survives logout (the same account uses the same pin)', async () => {
    state.userId = 'user-a';
    await saveKtConfigPin(pinFor(1));
    expect(state.rows.has(storedKey(ktConfigPinRowId('user-a')))).toBe(true);

    state.userId = undefined;
    expect(await loadKtConfigPin()).toBeUndefined();
    expect(state.rows.size).toBe(1);

    state.userId = 'user-a';
    const restored = await loadKtConfigPin();
    expect(restored?.mode).toBe(1);
    expect(restored?.abiVersion).toBe(2);
  });

  it('another account does not read the first account\'s pin', async () => {
    state.userId = 'user-a';
    await saveKtConfigPin(pinFor(1));

    state.userId = 'user-b';
    expect(await loadKtConfigPin()).toBeUndefined();

    await saveKtConfigPin(pinFor(2));
    expect((await loadKtConfigPin())?.mode).toBe(2);

    state.userId = 'user-a';
    expect((await loadKtConfigPin())?.mode).toBe(1);
  });

  it('without an account id it reads and writes nothing', async () => {
    state.userId = 'user-a';
    await saveKtConfigPin(pinFor(1));

    state.userId = undefined;
    expect(await loadKtConfigPin()).toBeUndefined();
    await saveKtConfigPin(pinFor(3));
    expect(state.rows.size).toBe(1);
    expect(state.rows.has(storedKey(ktConfigPinRowId('user-a')))).toBe(true);
  });

  it('distinguishes unpinned, unknown account, and unreadable row', async () => {
    state.userId = 'user-a';
    expect(await resolveKtConfigPin()).toEqual({ status: 'empty' });

    await saveKtConfigPin(pinFor(1));
    expect((await resolveKtConfigPin()).status).toBe('pin');

    state.userId = undefined;
    expect((await resolveKtConfigPin()).status).toBe('unknown-account');

    state.userId = 'user-a';
    state.rows.set(storedKey(ktConfigPinRowId('user-a')), {
      id: ktConfigPinRowId('user-a'),
      blob: 'not-json',
    });
    expect((await resolveKtConfigPin()).status).toBe('unreadable');

    state.rows.set(storedKey(ktConfigPinRowId('user-a')), {
      id: ktConfigPinRowId('user-a'),
      blob: 'ENC1:' + JSON.stringify({ abiVersion: 2, mode: 1, signatureKey: 'short' }),
    });
    expect((await resolveKtConfigPin()).status).toBe('unreadable');
  });

  it('clearKtConfigPin deletes ALL pins (deliberate rotation), not one account', async () => {
    state.userId = 'user-a';
    await saveKtConfigPin(pinFor(1));
    state.userId = 'user-b';
    await saveKtConfigPin(pinFor(2));
    expect(state.rows.size).toBe(2);

    await clearKtConfigPin();
    expect(state.rows.size).toBe(0);
  });
});
