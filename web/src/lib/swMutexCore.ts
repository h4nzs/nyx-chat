// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

export const LOCK_STALE_MS = 4000;

export interface MutexEntry {
  holderId: string;
  lastBeat: number;
}

export type MutexRegistry = Record<string, MutexEntry>;

export type MutexRequest =
  | { type: 'ACQUIRE'; lockName: string; holderId: string; now: number }
  | { type: 'HEARTBEAT'; lockName: string; holderId: string; now: number }
  | { type: 'RELEASE'; lockName: string; holderId: string; now: number };

export type MutexResponse = { granted: boolean; holder: 'you' | 'other' | 'none' };

export function createMutexRegistry(): MutexRegistry {
  return {};
}

export function sweepStaleLocks(registry: MutexRegistry, now: number): void {
  for (const name of Object.keys(registry)) {
    const entry = registry[name];
    if (entry && now - entry.lastBeat > LOCK_STALE_MS) {
      delete registry[name];
    }
  }
}

export function acquireLock(
  registry: MutexRegistry,
  req: Extract<MutexRequest, { type: 'ACQUIRE' }>
): MutexResponse {
  sweepStaleLocks(registry, req.now);
  const existing = registry[req.lockName];
  if (existing && existing.holderId !== req.holderId) {
    return { granted: false, holder: 'other' };
  }
  registry[req.lockName] = { holderId: req.holderId, lastBeat: req.now };
  return { granted: true, holder: 'you' };
}

export function heartbeatLock(
  registry: MutexRegistry,
  req: Extract<MutexRequest, { type: 'HEARTBEAT' }>
): MutexResponse {
  sweepStaleLocks(registry, req.now);
  const existing = registry[req.lockName];
  if (!existing) return { granted: false, holder: 'none' };
  if (existing.holderId !== req.holderId) return { granted: false, holder: 'other' };
  existing.lastBeat = req.now;
  return { granted: true, holder: 'you' };
}

export function releaseLock(
  registry: MutexRegistry,
  req: Extract<MutexRequest, { type: 'RELEASE' }>
): MutexResponse {
  sweepStaleLocks(registry, req.now);
  const existing = registry[req.lockName];
  if (!existing) return { granted: false, holder: 'none' };
  if (existing.holderId !== req.holderId) return { granted: false, holder: 'other' };
  delete registry[req.lockName];
  return { granted: true, holder: 'you' };
}

export function handleMutexRequest(registry: MutexRegistry, req: MutexRequest): MutexResponse {
  switch (req.type) {
    case 'ACQUIRE':
      return acquireLock(registry, req);
    case 'HEARTBEAT':
      return heartbeatLock(registry, req);
    case 'RELEASE':
      return releaseLock(registry, req);
  }
}
