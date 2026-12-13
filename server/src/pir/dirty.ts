// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { redisClient } from '../lib/redis.js';
import { isPirEnabled } from './config.js';

export const PIR_SNAPSHOT_GEN_KEY = 'pir:snapshot:gen';
export const PIR_SNAPSHOT_BUILT_KEY = 'pir:snapshot:built';

export interface PirDirtyRedis {
  incr(key: string): Promise<number>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
}

export interface PirDirtyDeps {
  redis?: PirDirtyRedis;
  env?: NodeJS.ProcessEnv;
}

function parseGeneration(raw: string | null): number {
  const parsed = Number.parseInt(String(raw ?? ''), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

export async function markPirSnapshotDirty(
  reason: string,
  deps: PirDirtyDeps = {},
): Promise<boolean> {
  const redis = deps.redis ?? redisClient;
  if (!isPirEnabled(deps.env ?? process.env)) return false;
  try {
    await redis.incr(PIR_SNAPSHOT_GEN_KEY);
    return true;
  } catch (error) {
    console.warn(
      `[PIR] gagal menandai snapshot basi (${reason}):`,
      error instanceof Error ? error.message : error,
    );
    return false;
  }
}

export async function pirSnapshotGeneration(
  redis: PirDirtyRedis = redisClient,
): Promise<number> {
  return parseGeneration(await redis.get(PIR_SNAPSHOT_GEN_KEY));
}

export async function pirSnapshotBuiltGeneration(
  redis: PirDirtyRedis = redisClient,
): Promise<number> {
  return parseGeneration(await redis.get(PIR_SNAPSHOT_BUILT_KEY));
}

export async function markPirSnapshotBuilt(
  redis: PirDirtyRedis = redisClient,
  generation?: number,
): Promise<void> {
  const value = generation ?? (await pirSnapshotGeneration(redis));
  if (value <= 0) return;
  await redis.set(PIR_SNAPSHOT_BUILT_KEY, String(value));
}
