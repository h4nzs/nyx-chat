// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { ApiError } from './errors.js';

export const DEFAULT_REFRESH_REPLAY_GRACE_MS = 120_000;
export const MAX_REFRESH_REPLAY_GRACE_MS = 24 * 60 * 60 * 1000;

export type RefreshReplayDecision = 'benign' | 'reuse' | 'session_ended';

export interface LiveRefreshTip {
  id: string;
  replacesId: string | null;
  createdAt: Date;
}

export interface LiveRefreshTipRow {
  id: string;
  replacedById: string | null;
  createdAt: Date;
}

export interface RefreshReplayDb {
  refreshToken: {
    findFirst(args: {
      where: { familyId: string; deviceId: string; revokedAt: null };
      orderBy: { createdAt: 'desc' };
      select: { id: true; replacedById: true; createdAt: true };
    }): Promise<LiveRefreshTipRow | null>;
  };
}

// Do not filter the tip by replacedById: null — only revokedAt: null marks liveness.
export async function loadLiveRefreshTip(
  db: RefreshReplayDb,
  familyId: string,
  deviceId: string,
): Promise<LiveRefreshTip | null> {
  const row = await db.refreshToken.findFirst({
    where: { familyId, deviceId, revokedAt: null },
    orderBy: { createdAt: 'desc' },
    select: { id: true, replacedById: true, createdAt: true },
  });
  if (!row) return null;
  return {
    id: row.id,
    replacesId: row.replacedById,
    createdAt: new Date(row.createdAt),
  };
}

export function refreshReplayGraceMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.REFRESH_REPLAY_GRACE_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_REFRESH_REPLAY_GRACE_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_REFRESH_REPLAY_GRACE_MS;
  return Math.min(Math.floor(parsed), MAX_REFRESH_REPLAY_GRACE_MS);
}

export function classifyRefreshReplay(input: {
  presentedId: string;
  tip: LiveRefreshTip | null;
  now: number;
  graceMs?: number;
}): RefreshReplayDecision {
  const { presentedId, tip } = input;
  if (!tip) return 'session_ended';

  const graceMs = input.graceMs ?? DEFAULT_REFRESH_REPLAY_GRACE_MS;
  const age = input.now - new Date(tip.createdAt).getTime();
  const withinGrace = Number.isFinite(age) && age >= 0 && age <= graceMs;

  // Only the direct successor counts as a benign retry.
  const isImmediateSuccessor = tip.replacesId === presentedId;

  return isImmediateSuccessor && withinGrace ? 'benign' : 'reuse';
}

export function sessionEndedError(): ApiError {
  return new ApiError(401, 'Session has ended. Please login again.');
}
