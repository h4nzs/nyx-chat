// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { closeKeyVault, keyVault } from '../idbKv';

describe('keyVault (IndexedDB mentah)', () => {
  it('menyimpan, membaca, dan menghapus nilai', async () => {
    await keyVault.put({ key: 'a', value: new Uint8Array([1, 2, 3]) });
    const value = await keyVault.get<Uint8Array>('a');
    expect(Array.from(value ?? [])).toEqual([1, 2, 3]);
    expect(await keyVault.keys()).toContain('a');

    await keyVault.delete('a');
    expect(await keyVault.get('a')).toBeUndefined();
  });

  it('deleteByPrefix hanya menghapus kunci yang cocok', async () => {
    await keyVault.put({ key: 'keychain:x:1', value: 1 });
    await keyVault.put({ key: 'keychain:x:2', value: 2 });
    await keyVault.put({ key: 'lain', value: 3 });

    await keyVault.deleteByPrefix('keychain:x:');

    expect(await keyVault.keys()).toEqual(['lain']);
  });

  it('clear mengosongkan vault', async () => {
    await keyVault.put({ key: 'k', value: 'v' });
    await keyVault.clear();
    expect(await keyVault.keys()).toEqual([]);
  });

  it('closeKeyVault membuat deleteDatabase berjalan, bukan terblokir', async () => {
    await keyVault.put({ key: 'nyx_panic_hash', value: 'x' });
    await closeKeyVault();

    const outcome = await new Promise<string>((resolve) => {
      const request = indexedDB.deleteDatabase('nyx-key-vault');
      request.onsuccess = () => resolve('success');
      request.onblocked = () => resolve('blocked');
      request.onerror = () => resolve('error');
    });
    expect(outcome).toBe('success');

    expect(await keyVault.get('nyx_panic_hash')).toBeUndefined();
  });
});
