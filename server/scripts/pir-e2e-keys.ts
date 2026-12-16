// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mlDsaKeygen } from '@nyx/shared';

// Writes one 32-byte seed per role (0600) and prints the base64url public keys.
const outDir = process.env.OUT_DIR;
if (!outDir) throw new Error('OUT_DIR is required');

mkdirSync(outDir, { recursive: true });
const result: Record<string, { publicKey: string; file: string }> = {};

for (const id of ['a', 'b']) {
  // Deterministic per role: Playwright loads this in the webServer process and again in the worker, and random seeds would give the two different keys (PIR_MANIFEST_INVALID).
  const seed = createHash('sha256').update(`nyx-pir-e2e-key:${id}`).digest();
  const { publicKey } = mlDsaKeygen(seed);
  const file = path.join(outDir, `${id}.key`);
  writeFileSync(file, seed.toString('hex'), { mode: 0o600 });
  result[id] = { publicKey: Buffer.from(publicKey).toString('base64url'), file };
}

process.stdout.write(JSON.stringify(result));
