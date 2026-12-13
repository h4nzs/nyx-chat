// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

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

describe('pin konfigurasi KT per akun', () => {
  beforeEach(() => {
    state.rows.clear();
    state.userId = undefined;
  });

  it('PK memuat id akun, bukan baris global', () => {
    expect(ktConfigPinRowId('user-a')).toBe(`${KT_CONFIG_ROW_ID}:user-a`);
    expect(ktConfigPinRowId('user-a')).not.toBe(ktConfigPinRowId('user-b'));
  });

  it('pin bertahan setelah logout (akun yang sama memakai pin yang sama)', async () => {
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

  it('akun lain tidak membaca pin akun pertama', async () => {
    state.userId = 'user-a';
    await saveKtConfigPin(pinFor(1));

    state.userId = 'user-b';
    expect(await loadKtConfigPin()).toBeUndefined();

    await saveKtConfigPin(pinFor(2));
    expect((await loadKtConfigPin())?.mode).toBe(2);

    state.userId = 'user-a';
    expect((await loadKtConfigPin())?.mode).toBe(1);
  });

  it('tanpa id akun tidak membaca dan tidak menulis apa pun', async () => {
    state.userId = 'user-a';
    await saveKtConfigPin(pinFor(1));

    state.userId = undefined;
    expect(await loadKtConfigPin()).toBeUndefined();
    await saveKtConfigPin(pinFor(3));
    expect(state.rows.size).toBe(1);
    expect(state.rows.has(storedKey(ktConfigPinRowId('user-a')))).toBe(true);
  });

  it('membedakan belum-di-pin, akun tidak diketahui, dan baris tidak terbaca', async () => {
    state.userId = 'user-a';
    expect(await resolveKtConfigPin()).toEqual({ status: 'empty' });

    await saveKtConfigPin(pinFor(1));
    expect((await resolveKtConfigPin()).status).toBe('pin');

    state.userId = undefined;
    expect((await resolveKtConfigPin()).status).toBe('unknown-account');

    state.userId = 'user-a';
    state.rows.set(storedKey(ktConfigPinRowId('user-a')), {
      id: ktConfigPinRowId('user-a'),
      blob: 'bukan-json',
    });
    expect((await resolveKtConfigPin()).status).toBe('unreadable');

    state.rows.set(storedKey(ktConfigPinRowId('user-a')), {
      id: ktConfigPinRowId('user-a'),
      blob: 'ENC1:' + JSON.stringify({ abiVersion: 2, mode: 1, signatureKey: 'pendek' }),
    });
    expect((await resolveKtConfigPin()).status).toBe('unreadable');
  });

  it('clearKtConfigPin menghapus SEMUA pin (rotasi yang disengaja), bukan satu akun', async () => {
    state.userId = 'user-a';
    await saveKtConfigPin(pinFor(1));
    state.userId = 'user-b';
    await saveKtConfigPin(pinFor(2));
    expect(state.rows.size).toBe(2);

    await clearKtConfigPin();
    expect(state.rows.size).toBe(0);
  });
});
