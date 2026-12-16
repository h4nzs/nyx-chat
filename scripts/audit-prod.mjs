#!/usr/bin/env node
// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Production audit gate.
 *
 * `pnpm audit --prod` alone also fails for advisories that have **no fix release
 * yet** — nothing can be installed, so the job goes red with no possible action. This
 * script still rejects every vulnerability, except those listed in
 * `scripts/audit-exceptions.json` with a written reason AND an expiry date. An
 * exception that is no longer used (the advisory is gone from the audit result) also
 * fails the gate, so the list does not pile up.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const EXCEPTIONS_PATH = new URL('./audit-exceptions.json', import.meta.url);
const today = new Date().toISOString().slice(0, 10);

/** `pnpm audit` exits non-zero when it finds something; the JSON is still read. */
function readAuditJson() {
  try {
    return execFileSync('pnpm', ['audit', '--prod', '--json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (error) {
    const stdout = typeof error?.stdout === 'string' ? error.stdout : '';
    if (!stdout.trim()) throw new Error(`pnpm audit failed with no output: ${error?.message ?? error}`);
    return stdout;
  }
}

const exceptions = JSON.parse(readFileSync(EXCEPTIONS_PATH, 'utf8'));
const audit = JSON.parse(readAuditJson());
const advisories = Object.values(audit.advisories ?? {});

const problems = [];
const accepted = [];

for (const advisory of advisories) {
  const id = advisory.github_advisory_id ?? String(advisory.id);
  const name = advisory.module_name ?? '(unknown)';
  const exception = exceptions[id];
  if (!exception) {
    problems.push(
      `${name}: ${id} (${advisory.severity}, vulnerable ${advisory.vulnerable_versions}) is not fixed and not listed as an exception`,
    );
    continue;
  }
  if (exception.package !== name) {
    problems.push(`${name}: exception ${id} is registered for package "${exception.package}"`);
    continue;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(exception.expires ?? '') || exception.expires < today) {
    problems.push(`${name}: exception ${id} expired (${exception.expires ?? 'no date'})`);
    continue;
  }
  if (String(exception.rationale ?? '').trim().length < 40) {
    problems.push(`${name}: exception ${id} without an adequate written reason`);
    continue;
  }
  accepted.push(`${name} ${id} (${advisory.severity}) — ditoleransi s/d ${exception.expires}`);
}

for (const id of Object.keys(exceptions)) {
  const stillReported = advisories.some((advisory) => (advisory.github_advisory_id ?? String(advisory.id)) === id);
  if (!stillReported) {
    problems.push(`exception ${id} is no longer needed (the advisory did not appear in the audit) — remove it from scripts/audit-exceptions.json`);
  }
}

for (const line of accepted) console.log(`[audit] accepted: ${line}`);

if (problems.length > 0) {
  console.error(`[audit] ${problems.length} problems in production dependencies:`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

console.log(`[audit] clean: 0 production vulnerabilities without an active exception (${accepted.length} exceptions)`);
