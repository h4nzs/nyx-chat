#!/usr/bin/env node
// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.join(here, '..')
const exceptionsPath = path.join(here, 'pq-only-exceptions.json')
const ALLOWED_TIER = 'tier-b'
const REQUIRED_TEXT_FIELDS = ['rationale', 'owner', 'threatModel', 'removalGate']

const ROOTS = ['web/src', 'server/src', 'packages/shared/src']
const SKIP_DIRS = new Set(['node_modules', 'dist', '__tests__', 'target', 'vendor'])
const SKIP_SUFFIXES = ['.test.ts', '.test.tsx', '.spec.ts', '.spec.tsx']

const PATTERNS = [
  ['crypto_box_seal', /crypto_box_seal\(/g],
  ['crypto_box_seal_open', /crypto_box_seal_open\(/g],
  ['crypto_box_keypair', /crypto_box_keypair/g],
  ['crypto_scalarmult_base', /crypto_scalarmult_base/g],
  ['crypto_scalarmult', /crypto_scalarmult\(/g],
  ['crypto_sign_ed25519_pk_to_curve25519', /crypto_sign_ed25519_pk_to_curve25519/g],
  ['crypto_sign_ed25519_sk_to_curve25519', /crypto_sign_ed25519_sk_to_curve25519/g],
  ['crypto_sign_seed_keypair', /crypto_sign_seed_keypair/g],
  ['crypto_sign_detached', /crypto_sign_detached/g],
  ['crypto_sign_verify_detached', /crypto_sign_verify_detached/g],
  ['RSABSSA', /RSABSSA/g],
  ['ECVRF', /ECVRF|ecvrf/g]
]
const KNOWN_SYMBOLS = new Set(PATTERNS.map(([name]) => name))

function collectFiles(relativeDir, out) {
  const absolute = path.join(repo, relativeDir)
  if (!existsSync(absolute)) return
  for (const entry of readdirSync(absolute)) {
    if (SKIP_DIRS.has(entry)) continue
    const childAbsolute = path.join(absolute, entry)
    const childRelative = `${relativeDir}/${entry}`
    if (statSync(childAbsolute).isDirectory()) {
      collectFiles(childRelative, out)
      continue
    }
    if (!/\.(ts|tsx)$/.test(entry)) continue
    if (SKIP_SUFFIXES.some((suffix) => entry.endsWith(suffix))) continue
    out.push(childRelative)
  }
}

function scan() {
  const files = []
  for (const root of ROOTS) collectFiles(root, files)

  const found = {}
  for (const relative of files) {
    const source = readFileSync(path.join(repo, relative), 'utf8')
    for (const [name, pattern] of PATTERNS) {
      pattern.lastIndex = 0
      const matches = source.match(pattern)
      if (!matches || matches.length === 0) continue
      found[relative] ??= {}
      found[relative][name] = matches.length
    }
  }

  const sorted = {}
  for (const file of Object.keys(found).sort()) {
    const symbols = {}
    for (const name of Object.keys(found[file]).sort()) symbols[name] = found[file][name]
    sorted[file] = symbols
  }
  return sorted
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function isIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

function validateEntry(file, symbol, entry, today, problems) {
  if (!isObject(entry)) {
    problems.push(`${file}: ${symbol}: exception must be an object`)
    return
  }
  if (entry.tier !== ALLOWED_TIER) {
    problems.push(
      `${file}: ${symbol}: tier must be ${ALLOWED_TIER} (Tier A has no classical-only exceptions)`
    )
  }
  for (const field of REQUIRED_TEXT_FIELDS) {
    if (typeof entry[field] !== 'string' || entry[field].trim() === '') {
      problems.push(`${file}: ${symbol}: missing ${field}`)
    }
  }
  if (typeof entry.reviewBy !== 'string' || entry.reviewBy.trim() === '') {
    problems.push(`${file}: ${symbol}: missing reviewBy`)
  } else if (!isIsoDate(entry.reviewBy)) {
    problems.push(`${file}: ${symbol}: reviewBy must be an ISO date (YYYY-MM-DD)`)
  } else if (entry.reviewBy < today) {
    problems.push(`${file}: ${symbol}: reviewBy ${entry.reviewBy} is expired (today ${today})`)
  }
}

function validateManifest(actual, exceptions, today) {
  const problems = []
  if (!isObject(exceptions)) {
    return ['pq-only-exceptions.json: root must be an object keyed by file']
  }

  for (const file of Object.keys(exceptions).sort()) {
    const entries = exceptions[file]
    if (!isObject(entries)) {
      problems.push(`${file}: exceptions must be an object keyed by symbol`)
      continue
    }
    for (const symbol of Object.keys(entries).sort()) {
      if (!KNOWN_SYMBOLS.has(symbol)) {
        problems.push(`${file}: ${symbol}: unknown symbol`)
      }
      if (!actual[file]?.[symbol]) {
        problems.push(`${file}: ${symbol}: stale exception (not found in scanned source)`)
      }
      validateEntry(file, symbol, entries[symbol], today, problems)
    }
  }

  for (const file of Object.keys(actual).sort()) {
    for (const symbol of Object.keys(actual[file]).sort()) {
      if (!exceptions[file]?.[symbol]) {
        problems.push(
          `${file}: ${symbol}: unlisted classical-only symbol (Tier A is PQ/hybrid only)`
        )
      }
    }
  }
  return problems
}

function countEntries(exceptions) {
  return Object.values(exceptions).reduce(
    (count, entries) => count + (isObject(entries) ? Object.keys(entries).length : 0),
    0
  )
}

function todayIso() {
  return new Date().toISOString().slice(0, 10)
}

function selfTest() {
  const today = '2026-12-21'
  const actual = { 'web/src/demo.ts': { RSABSSA: 1 } }
  const validEntry = {
    tier: 'tier-b',
    rationale: 'quota token pilot',
    owner: 'security-owner',
    reviewBy: '2027-01-31',
    threatModel: 'quantum break allows quota forgery only',
    removalGate: 'replace when a standardized PQ construction ships'
  }
  const withEntry = (entry) => ({ 'web/src/demo.ts': { RSABSSA: entry } })

  const cases = [
    ['valid Tier B acceptance', actual, withEntry(validEntry), null],
    ['missing owner', actual, withEntry({ ...validEntry, owner: '' }), 'missing owner'],
    [
      'missing review date',
      actual,
      withEntry({ ...validEntry, reviewBy: undefined }),
      'missing reviewBy'
    ],
    [
      'missing threat model',
      actual,
      withEntry({ ...validEntry, threatModel: '   ' }),
      'missing threatModel'
    ],
    ['expired review', actual, withEntry({ ...validEntry, reviewBy: '2026-12-20' }), 'expired'],
    [
      'unknown symbol',
      actual,
      { ...withEntry(validEntry), 'web/src/demo.ts': { UNKNOWN_SYMBOL: validEntry } },
      'unknown symbol'
    ],
    ['unlisted source symbol', actual, {}, 'unlisted classical-only symbol'],
    ['stale exception', {}, withEntry(validEntry), 'stale exception'],
    [
      'Tier A rejection',
      actual,
      withEntry({ ...validEntry, tier: 'tier-a' }),
      'tier must be tier-b'
    ]
  ]

  const failures = []
  for (const [name, source, manifest, expected] of cases) {
    const problems = validateManifest(source, manifest, today)
    const passed =
      expected === null
        ? problems.length === 0
        : problems.some((problem) => problem.includes(expected))
    if (!passed) failures.push(`${name}: ${problems.join('; ') || 'no problems reported'}`)
  }
  if (failures.length > 0) {
    console.error('PQ-only guard self-test failed:')
    for (const failure of failures) console.error(`  - ${failure}`)
    process.exit(1)
  }
  console.log(`PQ-only guard self-test passed (${cases.length} cases).`)
}

if (process.argv.includes('--self-test')) {
  selfTest()
  process.exit(0)
}

if (process.argv.includes('--write')) {
  console.error(
    'PQ-only guard: --write is disabled. Add an exact file+symbol entry to ' +
      `${path.relative(repo, exceptionsPath)} with tier, rationale, owner, reviewBy, ` +
      'threatModel, and removalGate; unlisted symbols cannot be baselined.'
  )
  process.exit(1)
}

if (!existsSync(exceptionsPath)) {
  console.error(`Exception manifest is missing: ${path.relative(repo, exceptionsPath)}`)
  process.exit(1)
}

const actual = scan()
const exceptions = JSON.parse(readFileSync(exceptionsPath, 'utf8'))
const problems = validateManifest(actual, exceptions, todayIso())
if (problems.length > 0) {
  console.error('PQ-only guard failed:')
  for (const problem of problems) console.error(`  - ${problem}`)
  console.error(
    'Remove the classical-only use or add a complete, unexpired Tier B allowlist entry.'
  )
  process.exit(1)
}

const symbols = Object.values(actual).reduce((count, found) => count + Object.keys(found).length, 0)
console.log(
  `PQ-only guard passed (${Object.keys(actual).length} files, ${symbols} classical-only symbols; ` +
    `Tier A: 0; Tier B allowlisted: ${countEntries(exceptions)}).`
)
