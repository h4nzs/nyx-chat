// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// Jitter hides the send-time fingerprint; opt-in, group messages only, content untouched.

import { GROUP_RELEASE_DELAY_MS, observeHistogram } from './metrics.js';

export const MAX_JITTER_MS = 2_000;

export function groupReleaseJitterMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.GROUP_RELEASE_JITTER_MS ?? '').trim();
  if (!raw) return 0;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(Math.floor(parsed), MAX_JITTER_MS);
}

export interface ReleaseJitterDeps {
  env?: NodeJS.ProcessEnv;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  observe?: (ms: number) => void;
}

const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export async function applyGroupReleaseJitter(
  isGroup: boolean,
  deps: ReleaseJitterDeps = {}
): Promise<number> {
  if (!isGroup) return 0;
  const maxMs = groupReleaseJitterMs(deps.env);
  if (maxMs <= 0) return 0;

  const random = deps.random ?? Math.random;
  const delayMs = Math.min(maxMs, Math.floor(random() * (maxMs + 1)));
  const observe = deps.observe ?? ((ms: number) => observeHistogram(GROUP_RELEASE_DELAY_MS, ms));
  observe(delayMs);
  if (delayMs > 0) {
    await (deps.sleep ?? realSleep)(delayMs);
  }
  return delayMs;
}
