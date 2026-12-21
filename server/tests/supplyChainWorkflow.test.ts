// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const workflow = readFileSync(
  new URL('../../.github/workflows/supply-chain.yml', import.meta.url),
  'utf8'
)

test('supply chain: cargo audit runs on a weekly schedule and on demand', () => {
  assert.match(workflow, /on:\s*\n\s*schedule:/)
  assert.match(workflow, /- cron: '\d+ \d+ \* \* \d+'/)
  assert.match(workflow, /workflow_dispatch:/)
  assert.match(workflow, /^\s*permissions:\s*\n\s*contents: read$/m)
  assert.match(workflow, /timeout-minutes: \d+/)
})

test('supply chain: cargo audit covers all six Cargo.lock files', () => {
  for (const dir of [
    'server/transport-sidecar',
    'packages/spqr-wasm',
    'packages/keytrans-v2',
    'packages/keytrans-wasm-v2',
    'tools/hpke-xwing-vector',
    'vendor/signal/spqr'
  ]) {
    assert.ok(workflow.includes(`- dir: ${dir}`), `cargo audit matrix is missing ${dir}`)
  }
  assert.match(workflow, /cargo audit -D warnings/)
  assert.match(workflow, /tool: cargo-audit@\d+\.\d+\.\d+/, 'cargo-audit must be version-pinned')
  assert.match(
    workflow,
    /--ignore RUSTSEC-\d{4}-\d{4}/,
    'audit exceptions must be listed by advisory ID'
  )
})

test('supply chain: third-party actions are pinned to full commit SHAs', () => {
  assert.doesNotMatch(workflow, /dtolnay\/rust-toolchain@(?!\w{40}\b)/)
  assert.doesNotMatch(workflow, /taiki-e\/install-action@(?!\w{40}\b)/)
  assert.match(workflow, /dtolnay\/rust-toolchain@[0-9a-f]{40}\b/)
  assert.match(workflow, /taiki-e\/install-action@[0-9a-f]{40}\b/)
})
