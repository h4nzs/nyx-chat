// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({ seed: new Uint8Array(32).fill(1) as Uint8Array | undefined }));

vi.mock('@store/auth', () => ({
  useAuthStore: {
    getState: () => ({ getMasterSeedIfUnlocked: () => authState.seed }),
  },
}));

import { deriveKtSearchIndexKey } from '../keychainDb';
import { ktSearchKeyRowId } from '../ktMonitoring';

describe('deriveKtSearchIndexKey (real libsodium KDF)', () => {
  beforeEach(() => {
    authState.seed = new Uint8Array(32).fill(1);
  });

  it('derives 32 bytes without throwing', async () => {
    const key = await deriveKtSearchIndexKey();
    expect(key).toBeInstanceOf(Uint8Array);
    expect(key.length).toBe(32);
    expect(key.some((byte) => byte !== 0)).toBe(true);
  });

  it('deterministic for the same masterSeed', async () => {
    const first = await deriveKtSearchIndexKey();
    const second = await deriveKtSearchIndexKey();
    expect(Array.from(first)).toEqual(Array.from(second));
  });

  it('different for a different masterSeed', async () => {
    const first = await deriveKtSearchIndexKey();
    authState.seed = new Uint8Array(32).fill(2);
    const second = await deriveKtSearchIndexKey();
    expect(Array.from(first)).not.toEqual(Array.from(second));
  });

  it('throws (does not silently write) when the vault is locked', async () => {
    authState.seed = undefined;
    await expect(deriveKtSearchIndexKey()).rejects.toThrow(/masterSeed/);
  });

  it('KT row PK = 32-byte HMAC from the derived key, not the raw search key', async () => {
    const searchKey = new Uint8Array(32).fill(9);
    const rowId = await ktSearchKeyRowId(searchKey);
    expect(rowId).toMatch(/^[0-9a-f]{64}$/);
    expect(rowId).not.toBe(Array.from(searchKey, (b) => b.toString(16).padStart(2, '0')).join(''));
  });
});
