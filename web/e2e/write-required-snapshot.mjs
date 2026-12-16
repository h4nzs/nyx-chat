// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { flattenTests } from './verify-required-tests.mjs';

const PROJECTS = ['chromium', 'chrome'];
const out = path.resolve(process.argv[2] ?? 'e2e/required-tests.snapshot.json');

function listTests(project) {
  const stdout = execFileSync(
    process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
    ['exec', 'playwright', 'test', '--list', '--reporter=json', `--project=${project}`],
    { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  );
  const start = stdout.indexOf('{');
  if (start === -1) throw new Error(`report JSON ${project} not found in stdout`);
  return JSON.parse(stdout.slice(start));
}

const projects = {};
for (const project of PROJECTS) {
  const report = listTests(project);
  projects[project] = [
    ...new Set(
      flattenTests(report)
        .filter((t) => t.projectName === project)
        .map((t) => `${t.file}::${t.title}`)
    ),
  ].sort();
  console.log(`snapshot: ${project} → ${projects[project].length} tes`);
}

writeFileSync(
  out,
  `${JSON.stringify(
    {
      version: 1,
      note: 'Set of file::title entries guarded by the E2E gate. Update with pnpm --filter nyx-web run test:e2e:snapshot; do not edit by hand.',
      projects,
    },
    null,
    2
  )}\n`
);
console.log(`snapshot written: ${out}`);
