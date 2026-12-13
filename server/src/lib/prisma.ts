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
if (env !== 'development' && env !== 'test' && !isLocalDb) {
  finalUrl += `${connectionString.includes('?') ? '&' : '?'}sslmode=require`;
}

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