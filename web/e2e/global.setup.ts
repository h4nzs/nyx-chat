// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { execSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function globalSetup() {
  if (process.env.NYX_E2E_SKIP_RESET === '1') {
    console.log('⏭️  Global Setup: DB/Redis reset skipped (NYX_E2E_SKIP_RESET=1).');
    return;
  }

  console.log('🛠️ Running Global Setup for Playwright: Resetting Environment...');
  
  const serverDir = path.resolve(__dirname, '../../server');
  try {
    execSync('pnpm exec tsx scripts/reset-test-env.ts', {
      cwd: serverDir,
      stdio: 'inherit',
      env: {
        ...process.env,
        ...(process.env.NYX_E2E_DATABASE_URL
          ? { DATABASE_URL: process.env.NYX_E2E_DATABASE_URL }
          : {}),
      },
    });
  } catch (error) {
    console.error('❌ Global setup failed to reset the environment.');
    throw error;
  }
}

export default globalSetup;
