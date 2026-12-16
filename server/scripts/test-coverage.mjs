// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

// Read the test list from package.json instead of keeping a second list that drifts.
const manifest = new URL('../package.json', import.meta.url)
const { scripts } = JSON.parse(readFileSync(manifest, 'utf8'))
const testScript = String(scripts?.test ?? '')
const [runner, ...testArgs] = testScript.split(/\s+/).filter(Boolean)

if (runner === undefined || testArgs.length === 0) {
  console.error('test:coverage: cannot read the "test" script in server/package.json')
  process.exit(1)
}

// Floors from the 3 Nov 2026 baseline, lowered a few points to avoid CI flake. Raise them, never lower one without a reason.
const COVERAGE_THRESHOLDS = [
  '--test-coverage-lines=72',
  '--test-coverage-branches=78',
  '--test-coverage-functions=74'
]

// node --import tsx, not the tsx binary: the binary is only on PATH under pnpm run, and NODE_OPTIONS rejects the coverage flag.
const result = spawnSync(
  process.execPath,
  [
    '--enable-source-maps',
    '--experimental-test-coverage',
    ...COVERAGE_THRESHOLDS,
    '--import',
    'tsx',
    ...testArgs
  ],
  { stdio: 'inherit' }
)

if (result.error) {
  console.error('test:coverage failed to start the test runner:', result.error.message)
  process.exit(1)
}

process.exit(result.status ?? 1)
