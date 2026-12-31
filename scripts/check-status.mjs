#!/usr/bin/env node
// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
// Anti-drift gate for STATUS.md.
//
// STATUS.md may only contain facts that can be proven from the code. This script
// checks six things and fails (exit 1) when any of them does not match:
//
//   1. app version = `package.json`;
//   2. relay capability list = `SERVER_CAPABILITIES` in `packages/shared`;
//   3. every privacy route is really mounted in `server/src/app.ts`;
//   4. every privacy switch really exists in the code, and every known switch is
//      documented, so a new one cannot slip by;
//   5. the PIR suite and routes match `@nyx/shared` and the PIR router;
//   6. the production profile claims in STATUS.md match `.github/workflows/deploy.yml`.

import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const problems = []

const read = (relative) => readFileSync(path.join(root, relative), 'utf8')

const status = read('STATUS.md')
const lines = status.split('\n')

/** Lines under `## <title>` until the next heading. */
function section(title) {
  const start = lines.findIndex((line) => line.trim() === `## ${title}`)
  if (start < 0) {
    problems.push(`STATUS.md: section "## ${title}" is missing`)
    return []
  }
  const out = []
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index].startsWith('## ')) break
    out.push(lines[index])
  }
  return out
}

const bullets = (title) =>
  section(title)
    .map((line) => line.match(/^\s*-\s+(.+?)\s*$/)?.[1])
    .filter(Boolean)

// 1. Version
const versionLine = section('Version')
  .map((line) => line.match(/^-\s+app:\s*(\S+)/))
  .find(Boolean)
const packageVersion = JSON.parse(read('package.json')).version
if (!versionLine) {
  problems.push('STATUS.md: line "- app: <version>" not found')
} else if (versionLine[1] !== packageVersion) {
  problems.push(`STATUS.md: app version ${versionLine[1]} ≠ package.json ${packageVersion}`)
}

// 2. Relay capabilities
const transport = read('packages/shared/src/transport.ts')
const clientCapabilities = new Map()
for (const match of transport.matchAll(/^\s{2}([A-Z0-9_]+):\s*'([a-z0-9-]+)',?/gm)) {
  clientCapabilities.set(match[1], match[2])
}
const serverBlock = transport.match(
  /SERVER_CAPABILITIES: readonly string\[\]\s*=\s*\[([\s\S]*?)\];?/
)
const serverCapabilities = serverBlock
  ? [...serverBlock[1].matchAll(/CLIENT_CAPABILITIES\.([A-Z0-9_]+)/g)].map((match) => {
      const resolved = clientCapabilities.get(match[1])
      if (!resolved) problems.push(`transport.ts: ${match[1]} is not in CLIENT_CAPABILITIES`)
      return resolved
    })
  : []

if (serverCapabilities.length === 0) {
  problems.push('packages/shared/src/transport.ts: SERVER_CAPABILITIES could not be read')
}
const documentedCapabilities = bullets('Relay capabilities (SERVER_CAPABILITIES)')
for (const capability of serverCapabilities) {
  if (capability && !documentedCapabilities.includes(capability)) {
    problems.push(`STATUS.md: capability "${capability}" exists in the code but is not documented`)
  }
}
for (const documented of documentedCapabilities) {
  if (!serverCapabilities.includes(documented)) {
    problems.push(`STATUS.md: capability "${documented}" is not in SERVER_CAPABILITIES`)
  }
}

// 3. Privacy routes
const appSource = read('server/src/app.ts')
for (const route of bullets('Privacy routes (installed in server/src/app.ts)')) {
  if (!appSource.includes(`"${route}"`) && !appSource.includes(`'${route}'`)) {
    problems.push(`STATUS.md: route "${route}" is not mounted in server/src/app.ts`)
  }
}

// 4. Privacy switches
const documentedFlags = [...status.matchAll(/^\|\s*`([A-Z0-9_]+)`\s*\|/gm)].map((match) => match[1])
const PRIVACY_SWITCHES = [
  'PIR_ENABLED',
  'OHTTP_ENABLED',
  'KT_QUERY_URL',
  'KT_V2_SERVER_URL',
  'VITE_OHTTP_ENABLED',
  'VITE_PIR_ENABLED',
  'VITE_PIR_OPRF_ENABLED',
  'MAILBOX_PUSH_WAKEUP',
  'PRIVACY_STRICT_MODE',
  'PREVIEW_TOKEN_SECRET'
]

/** Every source file (minus tests/dist) as one string. */
function sourceBlob(directories) {
  const chunks = []
  const walk = (directory) => {
    for (const entry of readdirSync(directory)) {
      if (
        entry === 'node_modules' ||
        entry === 'dist' ||
        entry === '__tests__' ||
        entry === 'vendor'
      )
        continue
      const full = path.join(directory, entry)
      const stats = statSync(full)
      if (stats.isDirectory()) walk(full)
      else if (/\.(ts|tsx|mjs|js)$/.test(entry) && !/\.test\.|\.spec\./.test(entry)) {
        chunks.push(readFileSync(full, 'utf8'))
      }
    }
  }
  for (const directory of directories) walk(path.join(root, directory))
  return chunks.join('\n')
}

const sources = sourceBlob(['server/src', 'web/src'])
// The read may be `process.env.X`, `import.meta.env.X`, or an injected `env` parameter
// used by tests (`env.X`); what matters is that the property is read.
const present = (flag) => new RegExp(`\\.${flag}\\b`).test(sources)

for (const flag of documentedFlags) {
  if (!present(flag)) {
    problems.push(`STATUS.md: switch "${flag}" is not used in the code (wrong name or removed)`)
  }
}
for (const flag of PRIVACY_SWITCHES) {
  if (present(flag) && !documentedFlags.includes(flag)) {
    problems.push(`STATUS.md: privacy switch "${flag}" exists in the code but is not documented`)
  }
}

// 5. PIR suite and routes. The "## PIR" section may only name the suite and routes
// that really exist: the suite comes from the `@nyx/shared` contract, the routes from
// the PIR router.
const pirBullets = bullets('PIR')
const pirSuite = read('packages/shared/src/pir.ts').match(/PIR_SUITE\s*=\s*'([^']+)'/)?.[1]
const documentedSuite = pirBullets
  .map((line) => line.match(/^suite:\s*`([^`]+)`$/)?.[1])
  .find(Boolean)
if (!pirSuite || documentedSuite !== pirSuite) {
  problems.push(
    `STATUS.md: PIR suite ${documentedSuite ?? '(not documented)'} ≠ code ${pirSuite ?? '(PIR_SUITE unreadable)'}`
  )
}
const pirRouter = read('server/src/routes/pir.ts')
for (const route of pirBullets
  .filter((line) => line.startsWith('route:'))
  .join(' ')
  .matchAll(/`((?:GET|POST) [^`]+)`/g)) {
  const smell = route[1].split(' ')[1]
  if (!pirRouter.includes(`'${smell}'`)) {
    problems.push(`STATUS.md: PIR route "${route[1]}" is not in server/src/routes/pir.ts`)
  }
}

// 6. Production profile. The section may only claim flags the deploy workflow
// really sets and a VPS guard it really runs.
const deploySource = read('.github/workflows/deploy.yml')
const productionProfile = section('Production profile').join('\n')
const productionClaims = [
  ['VITE_OHTTP_ENABLED=1', 'VITE_OHTTP_ENABLED: "1"'],
  ['VITE_OHTTP_TOKEN_MODE=on', 'VITE_OHTTP_TOKEN_MODE: "on"'],
  ['VITE_PIR_ENABLED=1', 'VITE_PIR_ENABLED: "1"'],
  ['VITE_PIR_OPRF_ENABLED=1', 'VITE_PIR_OPRF_ENABLED: "1"'],
  ['VITE_PIR_MANIFEST_KEYS', 'VITE_PIR_MANIFEST_KEYS: ${{ secrets.VITE_PIR_MANIFEST_KEYS }}'],
  ['VITE_PIR_RELAYS', 'VITE_PIR_RELAYS: ${{ secrets.VITE_PIR_RELAYS }}']
]
for (const [claim, evidence] of productionClaims) {
  if (productionProfile.includes(claim) && !deploySource.includes(evidence)) {
    problems.push(`STATUS.md: production profile claims "${claim}" but deploy.yml does not set it`)
  }
}
if (
  productionProfile.includes('OHTTP_ENABLED=1') &&
  !deploySource.includes('validateProductionPrivacyProfile(process.env)')
) {
  problems.push(
    'STATUS.md: production profile claims the VPS privacy config guard but deploy.yml does not call it'
  )
}
if (
  productionProfile.includes('OHTTP_ENABLED=1') &&
  !deploySource.includes("from './dist/utils/productionProfileGuard.js'")
) {
  problems.push(
    'STATUS.md: production profile claims the VPS config guard but deploy.yml does not import the validator'
  )
}

// Result
if (problems.length > 0) {
  console.error('❌ STATUS.md does not match the code:')
  for (const problem of problems) console.error(`   - ${problem}`)
  console.error('\nFix STATUS.md (or the code) in the same commit.')
  process.exit(1)
}

console.log(
  `✅ STATUS.md matches: version ${packageVersion}, ${serverCapabilities.length} capabilities, ` +
    `${bullets('Privacy routes (installed in server/src/app.ts)').length} routes, ${documentedFlags.length} privacy switches.`
)
