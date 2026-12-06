// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [AUDIT recovery replay] `get` lalu `del` memberi dua request paralel
 * kesempatan membaca nonce yang sama. `consumeRecoveryNonce` memakai GETDEL,
 * jadi pemenang pertama menghapus nilai dan pemenang kedua mendapat null.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { consumeRecoveryNonce } from '../src/utils/recoveryNonce.js';

function makeStore(initial: Record<string, string>) {
  const values = new Map(Object.entries(initial));
  const calls: string[] = [];
  return {
    calls,
    store: {
      async getDel(key: string) {
        calls.push(key);
        const value = values.get(key) ?? null;
        values.delete(key);
        return value;
      },
    },
  };
}

test('consumeRecoveryNonce mengembalikan nonce kandidat pertama yang ada', async () => {
  const { store, calls } = makeStore({ 'recover_nonce:peppered': 'nonce-1' });
  const nonce = await consumeRecoveryNonce(store, ['raw', 'peppered']);

  assert.equal(nonce, 'nonce-1');
  assert.deepEqual(calls, ['recover_nonce:raw', 'recover_nonce:peppered']);
});

test('consumeRecoveryNonce hanya bisa dipakai sekali (paralel/retry)', async () => {
  const { store } = makeStore({ 'recover_nonce:id': 'nonce-1' });

  const [first, second] = await Promise.all([
    consumeRecoveryNonce(store, ['id']),
    consumeRecoveryNonce(store, ['id']),
  ]);

  assert.equal(first, 'nonce-1');
  assert.equal(second, null, 'request kedua tidak boleh mendapat nonce yang sama');
});

test('consumeRecoveryNonce mengembalikan null bila tidak ada kandidat', async () => {
  const { store } = makeStore({ 'recover_nonce:other': 'nonce-other' });
  assert.equal(await consumeRecoveryNonce(store, ['id']), null);
});
