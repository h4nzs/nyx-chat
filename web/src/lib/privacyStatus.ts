// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import type { PrivacyRoundTrips } from './privacyEvidence';

export type PrivacyLayerId = 'e2ee' | 'ratchet' | 'ohttp' | 'search' | 'kt';

export type PrivacyEvidence = 'active' | 'configured' | 'off' | 'unknown';

export interface PrivacyLayerStatus {
  id: PrivacyLayerId;
  state: PrivacyEvidence;
  params?: Record<string, string | number>;
}

export interface PrivacyKtEvidence {
  monitoredKeys: number;
  treeSize?: number;
  verifiedAt?: number;
}

export interface PrivacyStatusInput {
  ratchetSending: boolean;
  ohttp: boolean;
  oprf: boolean;
  pir: boolean;
  kt?: PrivacyKtEvidence | null;
  roundTrips?: PrivacyRoundTrips | null;
  now?: number;
}

export const KT_FRESH_MS = 7 * 24 * 60 * 60 * 1000;

export const ROUND_TRIP_FRESH_MS = KT_FRESH_MS;

function withRoundTrip(at: number | undefined, now: number): Pick<PrivacyLayerStatus, 'state' | 'params'> {
  if (at === undefined) return { state: 'configured' };
  const ageMs = Math.max(0, now - at);
  if (ageMs > ROUND_TRIP_FRESH_MS) return { state: 'configured' };
  return { state: 'active', params: { ageMs } };
}

export function buildPrivacyStatus(input: PrivacyStatusInput): PrivacyLayerStatus[] {
  const statuses: PrivacyLayerStatus[] = [
    { id: 'e2ee', state: 'active' },
  ];

  statuses.push({
    id: 'ratchet',
    state: input.ratchetSending ? 'active' : 'off',
  });

  statuses.push({
    id: 'ohttp',
    ...(input.ohttp ? withRoundTrip(input.roundTrips?.ohttp, input.now ?? Date.now()) : { state: 'off' as const }),
  });

  const searchState: PrivacyEvidence = input.pir && !input.oprf
    ? 'off'
    : input.oprf
      ? 'configured'
      : 'off';
  const searchRoundTrip = input.pir
    ? input.roundTrips?.pir
    : input.roundTrips?.oprf;
  const searchEvidence: Pick<PrivacyLayerStatus, 'state' | 'params'> =
    searchState === 'configured'
      ? withRoundTrip(searchRoundTrip, input.now ?? Date.now())
      : { state: searchState };
  statuses.push({
    id: 'search',
    state: searchEvidence.state,
    params: { pir: input.pir ? 1 : 0, oprf: input.oprf ? 1 : 0, ...searchEvidence.params },
  });

  const kt = input.kt;
  if (!kt || kt.monitoredKeys <= 0) {
    statuses.push({ id: 'kt', state: 'unknown' });
  } else {
    const now = input.now ?? Date.now();
    statuses.push({
      id: 'kt',
      state: 'active',
      params: {
        keys: kt.monitoredKeys,
        ...(kt.treeSize !== undefined ? { treeSize: kt.treeSize } : {}),
        ...(kt.verifiedAt !== undefined ? { ageMs: Math.max(0, now - kt.verifiedAt) } : {}),
      },
    });
  }

  return statuses;
}

export interface PrivacyStatusDeps {
  ratchetSending?: () => boolean;
  ohttpEnabled?: () => boolean;
  oprfEnabled?: () => boolean;
  pirEnabled?: () => boolean;
  loadKt?: () => Promise<PrivacyKtEvidence | null>;
  loadRoundTrips?: () => Promise<PrivacyRoundTrips>;
  now?: () => number;
}

export async function collectPrivacyStatus(
  deps: PrivacyStatusDeps = {}
): Promise<PrivacyLayerStatus[]> {
  const ratchetSending = deps.ratchetSending ?? (() => true);
  const ohttpEnabled = deps.ohttpEnabled ?? (await import('./ohttpClient')).ohttpEnabled;
  const oprfEnabled =
    deps.oprfEnabled ?? (await import('./searchOprfClient')).oprfSearchEnabled;
  const pirEnabled = deps.pirEnabled ?? (await import('./pirClient')).pirEnabled;
  const loadKt = deps.loadKt ?? loadKtEvidence;
  const loadRoundTrips =
    deps.loadRoundTrips ?? (await import('./privacyEvidence')).loadPrivacyRoundTrips;

  return buildPrivacyStatus({
    ratchetSending: ratchetSending(),
    ohttp: ohttpEnabled(),
    oprf: oprfEnabled(),
    pir: pirEnabled(),
    kt: await loadKt(),
    roundTrips: await loadRoundTrips(),
    now: (deps.now ?? Date.now)(),
  });
}

async function loadKtEvidence(): Promise<PrivacyKtEvidence | null> {
  try {
    const [{ decryptValueAtRest }, { loadKtStates, listKtMonitoringRows }] = await Promise.all([
      import('./keychainDb'),
      import('./ktMonitoring'),
    ]);
    const states = await loadKtStates();
    const withProof = states.filter((state) => state.treeHead !== undefined);
    if (withProof.length === 0) return null;

    const records = await listKtMonitoringRows();
    let verifiedAt: number | undefined;
    for (const record of records) {
      const plain = await decryptValueAtRest(record.updatedAt).catch(() => null);
      const parsed = plain ? Date.parse(plain) : Number.NaN;
      if (Number.isFinite(parsed) && (verifiedAt === undefined || parsed > verifiedAt)) {
        verifiedAt = parsed;
      }
    }

    const treeSize = withProof.reduce<number | undefined>(
      (max, state) => (state.treeSize !== undefined && (max === undefined || state.treeSize > max)
        ? state.treeSize
        : max),
      undefined
    );

    return { monitoredKeys: withProof.length, treeSize, verifiedAt };
  } catch {
    return null;
  }
}
