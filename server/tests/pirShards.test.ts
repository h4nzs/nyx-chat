// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  decodePirRecord,
  mlDsaKeygen,
  pirRecordCandidates,
  PIR_SUITE,
  type PirManifest,
} from '@nyx/shared';
import {
  buildPirShards,
  parsePirSlotTarget,
  planPirShards,
  serializePirShard,
} from '../src/pir/shards.js';
import {
  loadPirSigningKeyBytes,
  pirKeyId,
  verifyPirManifest,
  signPirManifest,
} from '../src/pir/manifest.js';
import type { PirRecordSource } from '../src/pir/snapshot.js';

const KEY = loadPirSigningKeyBytes(new Uint8Array(32).fill(3));

function indexFor(n: number): string {
  return createHash('sha256').update(`user-${n}`).digest('hex');
}

function source(n: number): PirRecordSource {
  return {
    id: `user-${n}`,
    encryptedProfile: null,
    isVerified: n % 2 === 0,
    hasCompletedOnboarding: true,
    oprfIndex: indexFor(n),
    device: null,
  };
}

function build(count: number, overrides: Record<string, unknown> = {}) {
  return buildPirShards(Array.from({ length: count }, (_, n) => source(n)), {
    recordBytes: 256,
    epoch: 7,
    operator: 'nyx-a',
    signingKey: KEY,
    ...overrides,
  });
}

function shardOf(hex: string, shardCount: number): number {
  const digest = createHash('sha256').update(Buffer.from(hex, 'hex')).digest();
  return digest.readUInt32BE(0) % shardCount;
}

function findSlot(artifact: { slots: Uint8Array[] }, hex: string): Uint8Array | null {
  const index = new Uint8Array(Buffer.from(hex, 'hex'));
  for (const slot of pirRecordCandidates(index, artifact.slots.length)) {
    const record = artifact.slots[slot]!;
    let decoded;
    try {
      decoded = decodePirRecord(record, index);
    } catch {
      continue;
    }
    if (decoded.status === 'ok') return record;
  }
  return null;
}

test('PIR shard: the plan splits by 50% capacity', () => {
  assert.deepEqual(planPirShards(1), { shardCount: 1, slotCount: 4096 });
  assert.deepEqual(planPirShards(2048), { shardCount: 1, slotCount: 4096 });
  assert.deepEqual(planPirShards(2049), { shardCount: 2, slotCount: 4096 });
  assert.equal(planPirShards(10, 5).slotCount, 8);
});

test('PIR shard: parsePirSlotTarget rounds up to a power of two', () => {
  assert.equal(parsePirSlotTarget(undefined), 4096);
  assert.equal(parsePirSlotTarget('1000'), 1024);
  assert.throws(() => parsePirSlotTarget('3'));
  assert.throws(() => parsePirSlotTarget('abc'));
});

test('PIR shard: every key can be found through 3 candidates', () => {
  const artifacts = build(40);
  assert.equal(artifacts.length, 1);
  const artifact = artifacts[0]!;
  assert.equal(artifact.manifest.suite, PIR_SUITE);
  assert.equal(artifact.manifest.entryCount, 40);
  assert.equal(artifact.manifest.slotCount, 4096);
  assert.equal(artifact.manifest.keyId, KEY.keyId);
  assert.match(artifact.manifest.dbRoot, /^[0-9a-f]{64}$/);

  for (let n = 0; n < 40; n += 1) {
    const record = findSlot(artifact, indexFor(n));
    assert.ok(record, `user-${n} not found in its candidate slots`);
  }
});

test('PIR shard: empty slots are zero and the record count equals entryCount', () => {
  const artifact = build(40)[0]!;
  let filled = 0;
  for (const slot of artifact.slots) {
    if (slot.some((byte) => byte !== 0)) filled += 1;
  }
  assert.equal(filled, artifact.manifest.entryCount);
});

test('PIR shard: a signed manifest can be verified', () => {
  const artifact = build(5)[0]!;
  assert.equal(verifyPirManifest(artifact.manifest, artifact.signature, KEY.publicKey), true);
  const other = mlDsaKeygen(new Uint8Array(32).fill(4));
  assert.equal(verifyPirManifest(artifact.manifest, artifact.signature, other.publicKey), false);
  assert.equal(verifyPirManifest(artifact.manifest, 'AAAA', KEY.publicKey), false);
});

test('PIR shard: the signature rejects a modified manifest', () => {
  const artifact = build(5)[0]!;
  const tampered: PirManifest = { ...artifact.manifest, epoch: artifact.manifest.epoch + 1 };
  assert.equal(verifyPirManifest(tampered, artifact.signature, KEY.publicKey), false);
});

test('PIR shard: build deterministik', () => {
  const first = build(30)[0]!;
  const second = build(30)[0]!;
  assert.equal(first.manifest.dbRoot, second.manifest.dbRoot);
  assert.deepEqual(
    first.slots.map((slot) => Buffer.from(slot).toString('hex')),
    second.slots.map((slot) => Buffer.from(slot).toString('hex')),
  );
});

test('PIR shard: multi-shard is consistent with the client shardOf', () => {
  const artifacts = build(20, { slotTarget: 4 });
  assert.ok(artifacts.length > 1, 'a small slotTarget must force many shards');
  const shardCount = artifacts[0]!.manifest.shardCount;
  assert.equal(artifacts.length, shardCount);

  for (const artifact of artifacts) {
    assert.equal(artifact.manifest.shardCount, shardCount);
    assert.ok(artifact.manifest.entryCount <= artifact.slots.length / 2);
  }
  for (let n = 0; n < 20; n += 1) {
    const shard = shardOf(indexFor(n), shardCount);
    const artifact = artifacts.find((item) => item.manifest.shard === shard);
    assert.ok(artifact, `user-${n} points to shard ${shard} which does not exist`);
    assert.ok(findSlot(artifact, indexFor(n)), `user-${n} not found in shard ${shard}`);
  }
});

test('PIR shard: records cannot be forged after build', () => {
  const artifact = build(5)[0]!;
  const index = new Uint8Array(Buffer.from(indexFor(2), 'hex'));
  const slot = pirRecordCandidates(index, artifact.slots.length)[0]!;
  const record = new Uint8Array(artifact.slots[slot]!);
  record.set(Buffer.from(indexFor(3), 'hex').subarray(0, 32), 1);
  assert.throws(() => decodePirRecord(record, index));
});

test('PIR shard: malformed inputs rejected', () => {
  assert.throws(() => buildPirShards([source(1), source(1)], {
    recordBytes: 256,
    epoch: 1,
    operator: 'nyx-a',
    signingKey: KEY,
  }));
  assert.throws(() => buildPirShards([{ ...source(1), oprfIndex: 'zz' }], {
    recordBytes: 256,
    epoch: 1,
    operator: 'nyx-a',
    signingKey: KEY,
  }));
  assert.throws(() => buildPirShards([], {
    recordBytes: 256,
    epoch: 1,
    operator: 'nyx-a',
    signingKey: KEY,
  }));
  assert.throws(() => build(2, { recordBytes: 128 }));
  assert.throws(() => build(2, { epoch: 0 }));
  assert.throws(() => build(2, { operator: 'x'.repeat(65) }));
});

test('PIR shard: binary serialization matches the manifest size', () => {
  const artifact = build(10)[0]!;
  const { bin, json } = serializePirShard(artifact);
  assert.equal(bin.length, artifact.manifest.slotCount * artifact.manifest.recordBytes);
  const parsed = JSON.parse(json) as { manifest: PirManifest; signature: string };
  assert.equal(parsed.manifest.dbRoot, artifact.manifest.dbRoot);
  assert.equal(verifyPirManifest(parsed.manifest, parsed.signature, KEY.publicKey), true);
});

test('PIR manifest: the signing key is validated', () => {
  assert.equal(KEY.keyId, pirKeyId(KEY.publicKey));
  assert.throws(() => loadPirSigningKeyBytes(new Uint8Array(31)));
  const artifact = build(2)[0]!;
  const other = loadPirSigningKeyBytes(new Uint8Array(32).fill(5));
  assert.throws(() => signPirManifest(artifact.manifest, other));
});
