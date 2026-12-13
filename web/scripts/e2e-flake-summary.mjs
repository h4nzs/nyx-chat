// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { flattenTests } from '../e2e/verify-required-tests.mjs';

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  return value === undefined || value.startsWith('--') ? fallback : value;
}

const reportPath = path.resolve(arg('report', 'playwright-report/results.json'));
const outDir = path.resolve(arg('out-dir', 'playwright-report'));

let report;
try {
  report = JSON.parse(readFileSync(reportPath, 'utf8'));
} catch (error) {
  console.error(`e2e-flake-summary: report tidak bisa dibaca (${reportPath}) — ${error.message}`);
  process.exit(0);
}

const rows = flattenTests(report);
const projects = {};

for (const row of rows) {
  const summary = (projects[row.projectName] ??= {
    total: 0,
    passed: 0,
    flaky: 0,
    failed: 0,
    skipped: 0,
    flakyTests: [],
  });
  summary.total += 1;
  if (row.status === 'expected') summary.passed += 1;
  else if (row.status === 'flaky') {
    summary.flaky += 1;
    summary.flakyTests.push(`${row.file} › ${row.title}`);
  } else if (row.status === 'unexpected') {
    summary.failed += 1;
    summary.failedTests ??= [];
    summary.failedTests.push(`${row.file} › ${row.title}`);
  } else if (row.status === 'skipped') summary.skipped += 1;
}

const lines = [
  '# Ringkasan flake E2E',
  '',
  `Report: \`${path.relative(process.cwd(), reportPath)}\``,
  '',
  '| Project | Tes | Lulus | Flaky (lulus setelah retry) | Gagal | Skip |',
  '|---|---|---|---|---|---|',
];
for (const [project, s] of Object.entries(projects)) {
  lines.push(`| ${project} | ${s.total} | ${s.passed} | ${s.flaky} | ${s.failed} | ${s.skipped} |`);
}
for (const [project, s] of Object.entries(projects)) {
  if (s.flakyTests.length === 0) continue;
  lines.push('', `## Flaky — ${project}`, '');
  for (const test of s.flakyTests) lines.push(`- ${test}`);
}
lines.push('');

const markdown = `${lines.join('\n')}\n`;
mkdirSync(outDir, { recursive: true });
writeFileSync(path.join(outDir, 'flake-summary.json'), `${JSON.stringify({ projects }, null, 2)}\n`);
writeFileSync(path.join(outDir, 'flake-summary.md'), markdown);
console.log(markdown);
