// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  registerSocketInRegistry,
  collectTargets,
  collectTargetsForUsers,
  downstreamRecipients,
  removeSocketFromRegistry,
  type SocketRegistry,
} from '../src/realtime/gateway.js';

function makeFakeSocket(id: string) {
  const emitted: Record<string, unknown[]> = {};
  return {
    id,
    emit: (event: string, ...args: unknown[]) => {
      (emitted[event] ||= []).push(args);
      return true;
    },
    emitted,
  };
}

function newRegistry(): SocketRegistry {
  return new Map();
}

test('registerSocketInRegistry: two tabs with the same key do not overwrite each other', () => {
  const registry = newRegistry();
  const tabA = makeFakeSocket('A') as unknown as Parameters<typeof registerSocketInRegistry>[2];
  const tabB = makeFakeSocket('B') as unknown as Parameters<typeof registerSocketInRegistry>[2];

  registerSocketInRegistry(registry, 'u1:d1', tabA);
  registerSocketInRegistry(registry, 'u1:d1', tabB);

  const targets = collectTargets(registry, 'u1', 'd1');
  assert.equal(targets.length, 2, 'both tabs must be in the registry (none evicted)');
  assert.ok(targets.includes(tabA), 'tab A is still registered');
  assert.ok(targets.includes(tabB), 'tab B is registered');
});

test('downstreamRecipients: old frame = one user, multicast = unique list', () => {
  assert.deepEqual(downstreamRecipients('u1'), ['u1']);
  assert.deepEqual(
    downstreamRecipients('ignored', ['u1', 'u2', 'u1', '', 'u3']),
    ['u1', 'u2', 'u3'],
  );
  assert.deepEqual(downstreamRecipients('u1', []), ['u1'], 'empty list falls back to user_id');
  assert.deepEqual(downstreamRecipients('', []), []);
});

test('collectTargets: exact device_id targeting reaches both tabs (proof of no starvation)', () => {
  const registry = newRegistry();
  const tabA = makeFakeSocket('A') as unknown as Parameters<typeof registerSocketInRegistry>[2];
  const tabB = makeFakeSocket('B') as unknown as Parameters<typeof registerSocketInRegistry>[2];
  registerSocketInRegistry(registry, 'u1:d1', tabA);
  registerSocketInRegistry(registry, 'u1:d1', tabB);

  const targets = collectTargets(registry, 'u1', 'd1');
  for (const sock of targets) {
    (sock as unknown as ReturnType<typeof makeFakeSocket>).emit('message:new', { id: 'm1' });
  }
  assert.equal((tabA as unknown as ReturnType<typeof makeFakeSocket>).emitted['message:new']?.length, 1);
  assert.equal((tabB as unknown as ReturnType<typeof makeFakeSocket>).emitted['message:new']?.length, 1);
});

test('collectTargetsForUsers: one-pass multicast, no user prefix collision', () => {
  const registry = newRegistry();
  const u1d1 = makeFakeSocket('u1d1') as unknown as Parameters<typeof registerSocketInRegistry>[2];
  const u1d2 = makeFakeSocket('u1d2') as unknown as Parameters<typeof registerSocketInRegistry>[2];
  const u2d1 = makeFakeSocket('u2d1') as unknown as Parameters<typeof registerSocketInRegistry>[2];
  const u10d1 = makeFakeSocket('u10d1') as unknown as Parameters<typeof registerSocketInRegistry>[2];

  registerSocketInRegistry(registry, 'u1:d1', u1d1);
  registerSocketInRegistry(registry, 'u1:d2', u1d2);
  registerSocketInRegistry(registry, 'u2:d1', u2d1);
  registerSocketInRegistry(registry, 'u10:d1', u10d1);

  const multicast = collectTargetsForUsers(registry, ['u1', 'u2', 'u1']);
  assert.equal(multicast.length, 3, 'u1 two devices + u2 one device');
  assert.ok(multicast.includes(u1d1) && multicast.includes(u1d2) && multicast.includes(u2d1));
  assert.ok(!multicast.includes(u10d1), 'u10 does not match the u1 prefix');

  const device = collectTargetsForUsers(registry, ['u1', 'u2'], 'd1');
  assert.equal(device.length, 2, 'only device d1 of u1 and u2');
  assert.ok(device.includes(u1d1) && device.includes(u2d1));
  assert.ok(!device.includes(u1d2));
});

test('collectTargets: broadcast user-prefix returns all sockets from all devices', () => {
  const registry = newRegistry();
  const d1a = makeFakeSocket('d1a') as unknown as Parameters<typeof registerSocketInRegistry>[2];
  const d1b = makeFakeSocket('d1b') as unknown as Parameters<typeof registerSocketInRegistry>[2];
  const d2a = makeFakeSocket('d2a') as unknown as Parameters<typeof registerSocketInRegistry>[2];
  const other = makeFakeSocket('other') as unknown as Parameters<typeof registerSocketInRegistry>[2];

  registerSocketInRegistry(registry, 'u1:d1', d1a);
  registerSocketInRegistry(registry, 'u1:d1', d1b);
  registerSocketInRegistry(registry, 'u1:d2', d2a);
  registerSocketInRegistry(registry, 'u2:d9', other);

  const targets = collectTargets(registry, 'u1');
  assert.equal(targets.length, 3, 'all u1 device sockets (d1 x2 + d2 x1)');
  assert.ok(targets.includes(d1a) && targets.includes(d1b) && targets.includes(d2a));
  assert.ok(!targets.includes(other), 'sockets of other users are excluded');
});

test('removeSocketFromRegistry: deletes only that socket and cleans up empty sets', () => {
  const registry = newRegistry();
  const tabA = makeFakeSocket('A') as unknown as Parameters<typeof registerSocketInRegistry>[2];
  const tabB = makeFakeSocket('B') as unknown as Parameters<typeof registerSocketInRegistry>[2];
  registerSocketInRegistry(registry, 'u1:d1', tabA);
  registerSocketInRegistry(registry, 'u1:d1', tabB);

  removeSocketFromRegistry(registry, 'u1:d1', tabA);
  let targets = collectTargets(registry, 'u1', 'd1');
  assert.equal(targets.length, 1, 'after removing A, only B remains');
  assert.ok(targets.includes(tabB));

  removeSocketFromRegistry(registry, 'u1:d1', tabB);
  targets = collectTargets(registry, 'u1', 'd1');
  assert.equal(targets.length, 0, 'empty sets must be cleaned up');
  assert.equal(registry.size, 0, 'the key must be removed from the Map when the set is empty');
});
