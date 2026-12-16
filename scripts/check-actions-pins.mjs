// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Reject GitHub Actions pinned to a moving ref.
 *
 * `uses: owner/action@master` means the code that runs can change at any time with no
 * repo change — including in the deploy job that holds the VPS SSH key. This script
 * rejects `@master`, `@main`, `@HEAD`, `@latest`, `@dev`.
 *
 * A SHA pin (40 hex chars) is the strongest form and is used for actions that touch
 * deploy or secrets. A tag pin (`@v4`) is not rejected here, but it is printed so it
 * stays visible — an owner can move a tag too.
 *
 * Run: `node scripts/check-actions-pins.mjs`
 */

import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(here, '..');
const workflowsDir = path.join(repo, '.github', 'workflows');

const FLOATING = new Set(['master', 'main', 'HEAD', 'latest', 'dev', 'develop', 'canary', 'next']);
const SHA = /^[0-9a-f]{40}$/i;

const problems = [];
let shaPinned = 0;
let tagPinned = 0;

for (const file of readdirSync(workflowsDir)) {
  if (!/\.ya?ml$/.test(file)) continue;
  const lines = readFileSync(path.join(workflowsDir, file), 'utf8').split('\n');
  lines.forEach((line, index) => {
    const match = /^\s*-?\s*uses:\s*'?"?([^'"\s#]+)'?"?/.exec(line);
    if (!match) return;
    const ref = match[1];
    if (ref.startsWith('./') || ref.startsWith('docker://')) return;

    const at = ref.lastIndexOf('@');
    const where = `${file}:${index + 1}`;
    if (at === -1) {
      problems.push(`${where}: \`${ref}\` has no ref (use a SHA or a tag)`);
      return;
    }
    const pin = ref.slice(at + 1);
    if (FLOATING.has(pin)) {
      problems.push(`${where}: \`${ref}\` uses a moving ref — pin to a SHA (and write its tag in a comment)`);
    } else if (SHA.test(pin)) {
      shaPinned += 1;
    } else {
      tagPinned += 1;
    }
  });
}

if (problems.length > 0) {
  console.error('Action pin gate failed:');
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

console.log(
  `Action pin gate passed (${shaPinned} actions pinned to a SHA, ${tagPinned} to a tag — tags can move, prefer SHA for jobs that hold secrets).`
);
