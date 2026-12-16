// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import * as dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPirRefreshConfig, refreshPirSnapshot } from '../src/jobs/pirSnapshot.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env') });

// Manual shard build for after a restore or migration, without waiting for the 3-minute cron.
async function main(): Promise<void> {
  const config = loadPirRefreshConfig();
  if (!config) {
    throw new Error('PIR is not active: needs PIR_ENABLED=1, PIR_SERVERS, and PIR_ADMIN_TOKEN');
  }
  const { prisma } = await import('../src/lib/prisma.js');
  try {
    const result = await refreshPirSnapshot(config);
    console.log(
      `PIR shard: epoch=${result.epoch} entries=${result.entries} shards=${result.shards} ` +
        `dir=${config.shardDir ?? '-'}`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error('PIR shard failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
