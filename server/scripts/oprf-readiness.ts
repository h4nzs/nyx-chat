// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
import * as dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { oprfReadinessVerdict } from '../src/utils/oprfReadiness.js';
import { isSearchOprfEnabled } from '../src/utils/searchOprf.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env') });

// Read-only: writes nothing, triggers no rebuild, and prints no identity.
async function main(): Promise<void> {
  const requireReady = process.argv.includes('--require-ready');
  const { prisma } = await import('../src/lib/prisma.js');
  try {
    const [total, indexed, malformedRows] = await Promise.all([
      prisma.user.count(),
      prisma.user.count({ where: { oprfIndex: { not: null } } }),
      prisma.$queryRaw<{ count: number }[]>`
        SELECT count(*)::int AS count FROM "User"
        WHERE "oprfIndex" IS NOT NULL AND "oprfIndex" !~ '^[0-9a-f]{64}$'
      `,
    ]);

    // A missing index is only repaired on the next login: usernameHash is peppered, so a server-side backfill has no input.
    const verdict = oprfReadinessVerdict(
      { total, indexed, malformed: malformedRows[0]?.count ?? 0 },
      { requireReady, oprfEnabled: isSearchOprfEnabled() }
    );
    for (const line of verdict.lines) console.log(line);
    process.exitCode = verdict.code;
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error('OPRF readiness gagal:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
