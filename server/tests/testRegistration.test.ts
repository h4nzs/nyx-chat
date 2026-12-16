// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(
  readFileSync(path.join(here, '../package.json'), 'utf8')
) as { scripts: Record<string, string> };

function listedTestFiles(): string[] {
  const tokens = new Set<string>();
  for (const script of Object.values(pkg.scripts)) {
    for (const token of script.split(/\s+/)) {
      if (token.startsWith('tests/')) tokens.add(token);
    }
  }
  return [...tokens].sort();
}

function actualTestFiles(): string[] {
  return readdirSync(here)
    .filter((f) => f.endsWith('.test.ts'))
    .map((f) => `tests/${f}`)
    .sort();
}

test('every tests/*.test.ts file on disk is registered in package.json', () => {
  const listed = new Set(listedTestFiles());
  const missing = actualTestFiles().filter((f) => !listed.has(f));
  assert.deepEqual(
    missing,
    [],
    'a test file exists on disk but is NOT registered — CI will never run it. ' +
      'Add it to the `test` script (or another test script) in server/package.json.'
  );
});

test('no stale tests/… entries in package.json scripts', () => {
  const actual = new Set(actualTestFiles());
  const stale = listedTestFiles().filter((f) => !actual.has(f));
  assert.deepEqual(
    stale,
    [],
    'the package.json script lists a test file that no longer exists on disk — remove the entry.'
  );
});

test('test scripts run via tsx and tests/ entries point to existing files', () => {
  assert.match(pkg.scripts.test, /\btsx\b.*--test/, 'the `test` script must run via `tsx --test`');
  for (const entry of listedTestFiles()) {
    assert.ok(
      existsSync(path.join(here, path.basename(entry))),
      `entry ${entry} must point to an existing .ts file in tests/`
    );
  }
});
