// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Gate: transitive dependency pins must really apply.
 *
 * Why this exists: 31 security pins used to live in `resolutions` (root
 * `package.json`), and **pnpm ignores that key**. Not one of them applied, yet their
 * presence made reviewers think the issue was patched. This script refuses that state
 * again: `resolutions` must not exist, every `overrides` entry must appear in
 * `pnpm-lock.yaml` (a pin that does not change the lock applies to nothing), and
 * `allowBuilds` must be a boolean.
 *
 * Run: `node scripts/check-overrides.mjs`
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.join(here, '..')

const problems = []

function read(relative) {
  return readFileSync(path.join(repo, relative), 'utf8')
}

// 1. `resolutions` is a mechanism pnpm ignores; never bring it back.
let rootPkg
try {
  rootPkg = JSON.parse(read('package.json'))
} catch (error) {
  console.error(`package.json is not readable: ${error.message}`)
  process.exit(1)
}
if (rootPkg.resolutions && Object.keys(rootPkg.resolutions).length > 0) {
  problems.push(
    'package.json still contains `resolutions` — pnpm 11 ignores it; move it to `overrides:` in pnpm-workspace.yaml'
  )
}

// 2. Collect `overrides` with a simple line parser; no new dependency.
const workspaceLines = read('pnpm-workspace.yaml').split('\n')
const overrides = []
let section = null
for (const line of workspaceLines) {
  if (/^overrides:\s*$/.test(line)) {
    section = 'overrides'
    continue
  }
  if (/^\S/.test(line)) {
    section = line.startsWith('allowBuilds:') ? 'allowBuilds' : null
    continue
  }
  if (/^\s*#/.test(line)) continue
  if (section === 'overrides') {
    const match = /^\s{2}(['"]?)(.+?)\1:\s*(.+)$/.exec(line)
    if (match) {
      const key = match[2]
      const at = key.lastIndexOf('@')
      overrides.push({
        name: at > 0 ? key.slice(0, at) : key,
        range: match[3].trim().replace(/^['"]|['"]$/g, '')
      })
    }
  } else if (section === 'allowBuilds') {
    const match = /^\s{2}'?([^':]+)'?:\s*(.*)$/.exec(line)
    if (match && match[2].trim() !== 'true' && match[2].trim() !== 'false') {
      problems.push(`allowBuilds.${match[1]} is not a boolean (${match[2].trim() || 'empty'})`)
    }
  }
}

if (overrides.length === 0) problems.push('pnpm-workspace.yaml has no `overrides:` entries')

// 3. Every override must appear in the lockfile. A pin the lock does not use changes
//    no resolution, which is exactly the failure being audited.
const lock = read('pnpm-lock.yaml')
for (const { name } of overrides) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const entry = new RegExp(`^ {2}'?${escaped}@`, 'm')
  if (!entry.test(lock)) {
    problems.push(
      `override \`${name}\` is missing from pnpm-lock.yaml (the pin does not apply — remove it or run pnpm install)`
    )
  }
}

if (problems.length > 0) {
  console.error('pnpm override gate failed:')
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(1)
}

console.log(
  `pnpm override gate passed (${overrides.length} active overrides, no \`resolutions\`, boolean allowBuilds).`
)
