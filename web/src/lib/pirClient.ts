// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import {
  decodePirRecord,
  pirManifestsAgree,
  pirRecordCandidates,
  pirShardFor,
  pirShareLen,
  pirShareToggle,
  pirXor,
  type PirManifest,
} from '@nyx/shared';
import { ohttpEnabled, ohttpFetch, type OhttpHttpResult } from './ohttpClient';
import {
  PirError,
  checkPirEpoch,
  fetchPirManifest,
  fetchPirSummary,
  pirClientConfig,
  type PirClientServer,
} from './pirManifest';
import type { UserSearchHit } from './userSearch';

export { PirError };

const INDEX_HEX = /^[0-9a-f]{64}$/;

export function pirEnabled(): boolean {
  return import.meta.env.VITE_PIR_ENABLED === '1' && ohttpEnabled();
}

function toIndex(oprfIndexHex: string): Uint8Array {
  if (!INDEX_HEX.test(oprfIndexHex)) {
    throw new PirError('PIR_INDEX_INVALID', 'oprfIndex must be 32 bytes of lowercase hex');
  }
  const bytes = new Uint8Array(32);
  for (let offset = 0; offset < 32; offset += 1) {
    bytes[offset] = Number.parseInt(oprfIndexHex.slice(offset * 2, offset * 2 + 2), 16);
  }
  return bytes;
}

function randomShare(slotCount: number): Uint8Array {
  const share = new Uint8Array(pirShareLen(slotCount));
  globalThis.crypto.getRandomValues(share);
  return share;
}

async function postShare(
  server: PirClientServer,
  shard: number,
  share: Uint8Array,
): Promise<Uint8Array> {
  if (!ohttpEnabled()) throw new PirError('PIR_REQUIRES_OHTTP');
  let response: OhttpHttpResult;
  try {
    response = await ohttpFetch(`/api/pir/${server.id}/query?shard=${shard}`, {
      method: 'POST',
      headers: [
        ['content-type', 'application/octet-stream'],
        ['accept', 'application/octet-stream'],
      ],
      body: share,
      ...(server.relayUrl ? { relayUrl: server.relayUrl } : {}),
    });
  } catch (error) {
    if (error instanceof PirError) throw error;
    throw new PirError('PIR_UNAVAILABLE', `query ${server.id} failed`);
  }
  if (response.status < 200 || response.status >= 300) {
    throw new PirError('PIR_UNAVAILABLE', `query ${server.id} HTTP ${response.status}`);
  }
  return response.body;
}

function toHit(body: Uint8Array): UserSearchHit {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(body)) as unknown;
  } catch {
    throw new PirError('PIR_TAMPERED', 'record is not JSON');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new PirError('PIR_TAMPERED', 'record is not an object');
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.id !== 'string' || record.id === '') {
    throw new PirError('PIR_TAMPERED', 'record without an id');
  }
  const hit: UserSearchHit = { id: record.id };
  if (typeof record.encryptedProfile === 'string' || record.encryptedProfile === null) {
    hit.encryptedProfile = record.encryptedProfile;
  }
  if (typeof record.isVerified === 'boolean') hit.isVerified = record.isVerified;
  if (typeof record.pqPublicKey === 'string' || record.pqPublicKey === null) {
    hit.pqPublicKey = record.pqPublicKey;
  }
  if (typeof record.signingKeyV2 === 'string' || record.signingKeyV2 === null) {
    hit.signingKeyV2 = record.signingKeyV2;
  }
  return hit;
}

async function pairedManifests(
  shardCount: number,
  index: Uint8Array,
): Promise<PirManifest> {
  const config = pirClientConfig();
  const [first, second] = config.servers;
  const shard = pirShardFor(index, shardCount);
  const [a, b] = await Promise.all([
    fetchPirManifest(first, shard),
    fetchPirManifest(second, shard),
  ]);
  if (a.manifest.shardCount !== shardCount || b.manifest.shardCount !== shardCount) {
    throw new PirError('PIR_DESYNC', 'shardCount changed between requests');
  }
  if (!pirManifestsAgree(a.manifest, b.manifest)) {
    throw new PirError('PIR_DESYNC', `manifest shard ${shard} differs between servers`);
  }
  checkPirEpoch(a.manifest);
  return a.manifest;
}

export async function pirSearch(oprfIndexHex: string): Promise<UserSearchHit | null> {
  if (!pirEnabled()) throw new PirError('PIR_DISABLED');
  const index = toIndex(oprfIndexHex);
  const config = pirClientConfig();
  const [first, second] = config.servers;

  const [summaryA, summaryB] = await Promise.all([
    fetchPirSummary(first),
    fetchPirSummary(second),
  ]);
  if (summaryA.shardCount !== summaryB.shardCount || summaryA.epoch !== summaryB.epoch) {
    throw new PirError('PIR_DESYNC', 'manifest summary differs between servers');
  }

  const manifest = await pairedManifests(summaryA.shardCount, index);
  const candidates = pirRecordCandidates(index, manifest.slotCount);

  for (const slot of candidates) {
    const q1 = randomShare(manifest.slotCount);
    const q2 = q1.slice();
    pirShareToggle(q2, slot);
    const [a1, a2] = await Promise.all([
      postShare(first, manifest.shard, q1),
      postShare(second, manifest.shard, q2),
    ]);
    if (a1.length !== manifest.recordBytes || a2.length !== manifest.recordBytes) {
      throw new PirError('PIR_TAMPERED', 'response length does not match the manifest');
    }
    let decoded;
    try {
      decoded = decodePirRecord(pirXor(a1, a2), index);
    } catch {
      throw new PirError('PIR_TAMPERED', 'record verification failed');
    }
    if (decoded.status === 'ok') {
      notePirRoundTrip();
      return toHit(decoded.body);
    }
  }
  notePirRoundTrip();
  return null;
}

function notePirRoundTrip(): void {
  void import('./privacyEvidence')
    .then(({ recordPrivacyRoundTrip }) => recordPrivacyRoundTrip('pir'))
    .catch(() => {});
}
