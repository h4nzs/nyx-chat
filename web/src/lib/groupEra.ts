// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

export interface EraStateSnapshot {
  CK: string;
  N: number;
  eraCK?: string;
}

export function isSameEraDistribution(
  existing: EraStateSnapshot | null,
  incomingCK: string,
  incomingN: number
): boolean {
  if (!existing) return false;

  const incomingEraCK = incomingN === 0 ? incomingCK : undefined;

  if (existing.eraCK && incomingEraCK) {
    return existing.eraCK === incomingEraCK;
  }

  return existing.N >= incomingN &&
    (!existing.eraCK || !incomingEraCK || existing.eraCK === incomingEraCK);
}

export interface ChainRef {
  chainId?: string;
}

export interface ChainStateRef {
  chainId?: string;
  eraCK?: string;
  CK: string;
  archivedAt?: number;
}

export function pickChainState<T extends ChainStateRef>(
  states: T[],
  ref: ChainRef
): T | null {
  const id = typeof ref.chainId === 'string' && ref.chainId.length > 0 ? ref.chainId : null;
  if (!id) return null;

  const live = states.filter(s => !s.archivedAt);
  const archived = states.filter(s => !!s.archivedAt);

  for (const pool of [live, archived]) {
    const hit = pool.find(s => s.chainId === id);
    if (hit) return hit;
  }
  return null;
}

export function isArchivedEraReplay(
  states: (ChainStateRef & { chainId?: string })[],
  chainId: string
): boolean {
  return states.some(s => s.chainId === chainId && !!s.archivedAt);
}
