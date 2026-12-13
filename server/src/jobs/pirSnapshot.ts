// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import cron from 'node-cron';
import { prisma } from '../lib/prisma.js';
import { redisClient } from '../lib/redis.js';
import { isPirEnabled, loadPirConfig, type PirConfig } from '../pir/config.js';
import {
  markPirSnapshotBuilt,
  pirSnapshotBuiltGeneration,
  pirSnapshotGeneration,
  type PirDirtyRedis,
} from '../pir/dirty.js';
import { rebuildPirShards, type PirRebuildResult } from '../pir/rebuild.js';
import { runWithJobLock } from '../utils/jobLock.js';

export const PIR_REFRESH_CRON = '15 4 * * *';
export const PIR_DIRTY_REFRESH_CRON = '*/3 * * * *';

export function pirDirtyRefreshCron(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.PIR_DIRTY_REFRESH_CRON?.trim();
  if (!raw) return PIR_DIRTY_REFRESH_CRON;
  if (!cron.validate(raw)) {
    throw new Error(`PIR: PIR_DIRTY_REFRESH_CRON tidak valid: ${raw}`);
  }
  return raw;
}

export interface PirRefreshDeps {
  collect?: () => Promise<import('../pir/snapshot.js').PirRecordSource[]>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  redis?: PirDirtyRedis;
  signingKeys?: Map<string, import('../pir/manifest.js').PirSigningKey>;
}

async function collectSources(): Promise<import('../pir/snapshot.js').PirRecordSource[]> {
  const users = await prisma.user.findMany({
    where: { oprfIndex: { not: null } },
    select: {
      id: true,
      encryptedProfile: true,
      profileVersion: true,
      isVerified: true,
      hasCompletedOnboarding: true,
      oprfIndex: true,
      devices: {
        orderBy: [{ lastActiveAt: 'desc' }, { createdAt: 'desc' }],
        take: 1,
        select: { pqPublicKey: true, signingKeyV2: true },
      },
    },
  });
  return users.map((user) => ({
    id: user.id,
    encryptedProfile: user.encryptedProfile,
    profileVersion: user.profileVersion,
    isVerified: user.isVerified,
    hasCompletedOnboarding: user.hasCompletedOnboarding,
    oprfIndex: user.oprfIndex,
    device: user.devices[0] ?? null,
  }));
}

export function loadPirRefreshConfig(env: NodeJS.ProcessEnv = process.env): PirConfig | null {
  if (!isPirEnabled(env)) return null;
  if (!env.PIR_ADMIN_TOKEN?.trim()) {
    console.warn('[PIR] PIR_ADMIN_TOKEN kosong: refresh shard tidak akan dikirim ke sidecar');
    return null;
  }
  return loadPirConfig(env);
}

export async function refreshPirSnapshot(
  config: PirConfig,
  deps: PirRefreshDeps = {},
): Promise<PirRebuildResult> {
  return rebuildPirShards(config, {
    collect: deps.collect ?? collectSources,
    signingKeys: deps.signingKeys,
    fetchImpl: deps.fetchImpl,
    now: deps.now,
  });
}

export type PirDirtyOutcome = 'rebuilt' | 'clean' | 'unknown';

export async function refreshPirSnapshotIfDirty(
  config: PirConfig,
  deps: PirRefreshDeps = {},
): Promise<{ status: PirDirtyOutcome; epoch?: number; entries?: number }> {
  const redis = deps.redis ?? (redisClient as unknown as PirDirtyRedis);
  let generation: number;
  let built: number;
  try {
    generation = await pirSnapshotGeneration(redis);
    if (generation <= 0) return { status: 'clean' };
    built = await pirSnapshotBuiltGeneration(redis);
  } catch (error) {
    console.warn(
      '[PIR] status penanda tidak terbaca, rebuild interval dilewati:',
      error instanceof Error ? error.message : error,
    );
    return { status: 'unknown' };
  }
  if (built >= generation) return { status: 'clean' };

  const result = await refreshPirSnapshot(config, deps);
  try {
    await markPirSnapshotBuilt(redis, generation);
  } catch (error) {
    console.warn(
      '[PIR] gagal mencatat generasi yang sudah dibangun:',
      error instanceof Error ? error.message : error,
    );
  }
  return { status: 'rebuilt', epoch: result.epoch, entries: result.entries };
}

export function startPirSnapshotRefresher(
  env: NodeJS.ProcessEnv = process.env,
  deps: PirRefreshDeps = {},
): boolean {
  const config = loadPirRefreshConfig(env);
  if (!config) {
    console.log('[PIR] snapshot refresher nonaktif (PIR_ENABLED/PIR_ADMIN_TOKEN belum diatur)');
    return false;
  }
  if (!config.shardDir) {
    console.warn(
      '[PIR] PIR_SHARD_DIR kosong: sidecar yang restart harus menerima rebuild ulang',
    );
  }

  const dirtyCron = pirDirtyRefreshCron(env);
  // `running` guards this process only; the Redis job lock inside
  // runWithJobLock guards the N pm2 workers, so one refresh runs at a time.
  let running = false;
  const schedule = (cronExpr: string, run: () => Promise<void>) => {
    cron.schedule(cronExpr, () => runWithJobLock('pir-snapshot', 7200, async () => {
      if (running) {
        console.warn('[PIR] refresh dilewati: putaran sebelumnya masih berjalan');
        return;
      }
      running = true;
      try {
        await run();
      } catch (error) {
        console.error('[PIR] refresh gagal:', error instanceof Error ? error.message : error);
      } finally {
        running = false;
      }
    }));
  };

  schedule(PIR_REFRESH_CRON, async () => {
    const result = await refreshPirSnapshot(config, deps);
    console.log(
      `[PIR] shard diperbarui: epoch=${result.epoch} entries=${result.entries} shards=${result.shards} persisted=${result.persisted}`,
    );
  });

  schedule(dirtyCron, async () => {
    const result = await refreshPirSnapshotIfDirty(config, deps);
    if (result.status === 'rebuilt') {
      console.log(
        `[PIR] shard diperbarui (perubahan baru): epoch=${result.epoch} entries=${result.entries}`,
      );
    }
  });

  console.log(
    `[PIR] shard refresher aktif (harian ${PIR_REFRESH_CRON}, perubahan ${dirtyCron})`,
  );
  return true;
}
