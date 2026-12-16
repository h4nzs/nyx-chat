// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// oxlint is the only linter: ESLint cannot run on TypeScript 7 and must not
// come back without an explicit decision.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.join(here, '..', '..')

const MANIFESTS = [
  'package.json',
  'web/package.json',
  'server/package.json',
  'packages/shared/package.json',
  'marketing/package.json'
]

// Source directories that must not contain any eslint- directive.
const SOURCE_DIRS = ['web/src', 'server/src', 'packages/shared/src', 'marketing/src']

const LINT_SCRIPTS: Record<string, string> = {
  web: 'oxlint src e2e scripts',
  server: 'oxlint src tests scripts',
  marketing: 'oxlint src',
  'packages/shared': 'oxlint src'
}

const ESLINT_PACKAGE =
  /^(@eslint\/|eslint$|eslint-|typescript-eslint$|astro-eslint-parser$|globals$)/

function readJson(relativePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(repo, relativePath), 'utf8')) as Record<string, unknown>
}

test('oxlint is the only linter: no manifest carries an ESLint package', () => {
  const offenders: string[] = []
  for (const manifest of MANIFESTS) {
    const pkg = readJson(manifest)
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      const deps = (pkg[section] ?? {}) as Record<string, string>
      for (const name of Object.keys(deps)) {
        if (ESLINT_PACKAGE.test(name)) offenders.push(`${manifest} → ${section}: ${name}`)
      }
    }
  }
  assert.deepEqual(
    offenders,
    [],
    'ESLint packages must not return; the repo linter is oxlint (`.oxlintrc.json`)'
  )
})

test('oxlint is the only linter: ESLint configs stay deleted, every `lint` script uses oxlint', () => {
  for (const dir of ['web', 'server', 'marketing', 'packages/shared']) {
    for (const legacy of [
      'eslint.config.js',
      'eslint.config.mjs',
      'eslint.config.cjs',
      '.eslintrc',
      '.eslintrc.json',
      '.eslintrc.js',
      '.eslintrc.cjs',
      '.eslintignore'
    ]) {
      assert.equal(
        existsSync(path.join(repo, dir, legacy)),
        false,
        `${dir}/${legacy} must stay deleted (ESLint never ran on TS 7; see AGENTS.md)`
      )
    }
  }

  // Each package\'s lint must be oxlint, not tsc disguised as lint.
  for (const [dir, expected] of Object.entries(LINT_SCRIPTS)) {
    const pkg = readJson(`${dir}/package.json`)
    const scripts = (pkg.scripts ?? {}) as Record<string, string>
    assert.equal(scripts.lint, expected, `${dir}/package.json → scripts.lint must be "${expected}"`)
  }

  const rootScripts = (readJson('package.json').scripts ?? {}) as Record<string, string>
  assert.match(rootScripts.lint ?? '', /run lint/, 'root `lint` must forward to the packages')
  assert.doesNotMatch(rootScripts.lint ?? '', /eslint/, 'root `lint` must not call ESLint')
})

test('oxlint is the only linter: no dangling `eslint-disable` directives', () => {
  // Only eslint-disable is searched: oxlint syntax is the valid directive.
  const offenders: string[] = []

  const walk = (absolute: string, relative: string) => {
    for (const entry of readdirSync(absolute)) {
      const childAbsolute = path.join(absolute, entry)
      const childRelative = `${relative}/${entry}`
      if (statSync(childAbsolute).isDirectory()) {
        if (entry === 'node_modules' || entry === '__tests__') continue
        walk(childAbsolute, childRelative)
        continue
      }
      if (!/\.(ts|tsx|mts|cts)$/.test(entry)) continue

      const source = readFileSync(childAbsolute, 'utf8')
      source.split('\n').forEach((line, index) => {
        if (/eslint-disable/.test(line)) offenders.push(`${childRelative}:${index + 1}`)
      })
    }
  }

  for (const dir of SOURCE_DIRS) {
    const absolute = path.join(repo, dir)
    if (existsSync(absolute)) walk(absolute, dir)
  }

  assert.deepEqual(
    offenders,
    [],
    '`eslint-disable` directives are no longer processed as valid configuration; ' +
      'use `// oxlint-disable-next-line <rule>` on the exact line above the code'
  )
})

test('oxlint is the only linter: .gitignore no longer mentions the ESLint cache', () => {
  for (const ignore of ['web/.gitignore', 'marketing/.gitignore', '.gitignore']) {
    if (!existsSync(path.join(repo, ignore))) continue
    const content = readFileSync(path.join(repo, ignore), 'utf8')
    assert.doesNotMatch(
      content,
      /eslintcache/,
      `${ignore} still mentions .eslintcache (oxlint does not write that cache)`
    )
  }
})
