// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const workflow = readFileSync(
  new URL('../../.github/workflows/proofs.yml', import.meta.url),
  'utf8'
)

test('proofs: weekly schedule and on-demand run with bounded jobs', () => {
  assert.match(workflow, /on:\s*\n\s*schedule:/)
  assert.match(workflow, /- cron: '\d+ \d+ \* \* \d+'/)
  assert.match(workflow, /workflow_dispatch:/)
  assert.match(workflow, /^permissions:\s*\n\s*contents: read$/m)
  assert.equal(workflow.match(/timeout-minutes: \d+/g)?.length, 4)
})

test('proofs: invokes the vendored hax.py through python3 (not the exec bit)', () => {
  // hax.py is vendored with mode 100644; a bare ./hax.py fails with exit 126.
  assert.doesNotMatch(workflow, /\.\/hax\.py/)
  assert.match(workflow, /python3 hax\.py extract-proverif/)
  assert.match(workflow, /python3 hax\.py prove-proverif/)
  assert.match(workflow, /python3 hax\.py extract/)
  assert.match(workflow, /python3 hax\.py prove/)
})

test('proofs: third-party hax action is pinned to a commit SHA', () => {
  assert.match(workflow, /hacspec\/hax-actions@[0-9a-f]{40}\b/)
})
