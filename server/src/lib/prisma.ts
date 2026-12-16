// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { bucketTemporalArgs } from './temporalBuckets.js';

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error('DATABASE_URL is not defined in the environment variables.');
}

const env = process.env.NODE_ENV || 'development';

let finalUrl = connectionString;
const isLocalDb = /(^|@)(localhost|127\.0\.0\.1)(:|$|\/)/i.test(connectionString);
// Local Postgres must stay plaintext: its self-signed cert turns sslmode=require
// into TlsConnectionError on every query. Do not regress this.
if (env !== 'development' && env !== 'test' && !isLocalDb) {
  finalUrl += `${connectionString.includes('?') ? '&' : '?'}sslmode=require`;
}

// Explicit max: this is per pm2 worker, so the floor is max x cores, not max.
const pool = new Pool({
  connectionString: finalUrl,
  max: Number(process.env.DATABASE_POOL_MAX ?? 10),
});
const adapter = new PrismaPg(pool);

const base = new PrismaClient({
  adapter,
  log: env === 'development' ? ['query', 'error', 'warn'] : ['error'],
});

export const prisma = base.$extends({
  name: 'temporalBuckets',
  query: {
    $allModels: {
      async $allOperations({ model, operation, args, query }) {
        return query(bucketTemporalArgs(model, operation, args) as typeof args);
      },
    },
  },
}) as unknown as PrismaClient;

export default prisma;