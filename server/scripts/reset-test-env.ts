import * as dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

// Load environment variables
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env') });

// Initialize Prisma with the pg adapter explicitly, the same way
// server/src/lib/prisma.ts does.
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { createClient } from 'redis';

// PostgreSQL pool settings
const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error("DATABASE_URL is not set in the environment variables.");
}
const pool = new Pool({ connectionString });
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

const redisUrl = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
const redis = createClient({ url: redisUrl });

/**
 * Only loopback may be wiped. The old version matched `includes('postgres')`,
 * so any external URL (`postgres://user@db.prod/...`) slipped past the guard.
 * Parsing the hostname also prints the target without credentials, so an
 * operator can see which DB is about to lose its data.
 */
function assertLoopback(raw: string | undefined, label: string): URL {
  if (!raw) {
    console.error(`❌ ${label} is not set — nothing was deleted.`);
    process.exit(1);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    console.error(`❌ ${label} is not a parsable URL — nothing was deleted.`);
    process.exit(1);
  }
  const host = url.hostname;
  const isLoopback =
    host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  if (!isLoopback) {
    console.error(`❌ DANGER: ${label} points at a non-loopback host (${host}); wipe aborted.`);
    process.exit(1);
  }
  return url;
}

async function reset() {
  // 🚨 CRITICAL GUARDRAIL: production and external hosts must never be wiped.
  if (process.env.NODE_ENV === 'production') {
    console.error('❌ DANGER: Attempted to wipe database in production environment!');
    process.exit(1);
  }
  const dbTarget = assertLoopback(process.env.DATABASE_URL, 'DATABASE_URL');
  const redisTarget = assertLoopback(redisUrl, 'REDIS_URL');

  // Print the TARGET, not credentials: a self-hosting operator must be able to
  // see that E2E is about to wipe the application DB before it happens.
  console.log(
    `🔄 Resetting database "${dbTarget.pathname.replace(/^\//, '')}" on ${dbTarget.hostname} ` +
      `and Redis on ${redisTarget.hostname} for E2E tests...`
  );
  console.log(
    '   (use NYX_E2E_DATABASE_URL to point E2E at a separate DB — see docs/11)'
  );
  try {
    await prisma.$transaction([
      prisma.receiptBatch.deleteMany(),
      prisma.message.deleteMany(),
      prisma.userHiddenConversation.deleteMany(),
      prisma.conversation.deleteMany(),
      prisma.story.deleteMany(),
      prisma.sessionKey.deleteMany(),
      prisma.preKeyPage.deleteMany(),
      prisma.preKeyBundle.deleteMany(),
      prisma.refreshToken.deleteMany(),
      prisma.pushSubscription.deleteMany(),
      prisma.device.deleteMany(),
      prisma.authenticator.deleteMany(),
      prisma.blockedUser.deleteMany(),
      // [AUDIT report/media purge] Tables without an FK to User.
      prisma.report.deleteMany(),
      prisma.uploadedObject.deleteMany(),
      prisma.user.deleteMany(),
    ]);
    
    if (!redisUrl.includes('localhost') && !redisUrl.includes('127.0.0.1')) {
      console.error('❌ DANGER: Redis URL is not local! Aborting wipe.');
      process.exit(1);
    }
    await redis.connect();
    await redis.flushDb();
    await redis.quit();

    console.log('✅ Test environment reset successful.');
  } catch (error) {
    console.error('❌ Failed to reset test environment:', error);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
    // Make sure the pool is closed so the script can exit cleanly
    await pool.end();
  }
}

reset();
