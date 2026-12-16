// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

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

test('consumeRecoveryNonce returns the first existing candidate nonce', async () => {
  const { store, calls } = makeStore({ 'recover_nonce:peppered': 'nonce-1' });
  const nonce = await consumeRecoveryNonce(store, ['raw', 'peppered']);

  assert.equal(nonce, 'nonce-1');
  assert.deepEqual(calls, ['recover_nonce:raw', 'recover_nonce:peppered']);
});

test('consumeRecoveryNonce can be used only once (parallel/retry)', async () => {
  const { store } = makeStore({ 'recover_nonce:id': 'nonce-1' });

  const [first, second] = await Promise.all([
    consumeRecoveryNonce(store, ['id']),
    consumeRecoveryNonce(store, ['id']),
  ]);

  assert.equal(first, 'nonce-1');
  assert.equal(second, null, 'the second request must not get the same nonce');
});

test('consumeRecoveryNonce returns null when there is no candidate', async () => {
  const { store } = makeStore({ 'recover_nonce:other': 'nonce-other' });
  assert.equal(await consumeRecoveryNonce(store, ['id']), null);
});
