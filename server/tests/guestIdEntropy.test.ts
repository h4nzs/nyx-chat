// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const source = readFileSync(
  fileURLToPath(new URL('../src/routes/auth.ts', import.meta.url)),
  'utf8',
)

test('no guest/device id is truncated to 32 bits', () => {
  assert.doesNotMatch(
    source,
    /randomUUID\(\)\.substring\(\s*0\s*,\s*8\s*\)/,
    'guest ids must not be truncated to 8 hex characters',
  )
})

test('guestId & guestDeviceId use full UUIDs', () => {
  assert.match(source, /const guestId = `guest_\$\{crypto\.randomUUID\(\)\}`/)
  assert.match(source, /const guestDeviceId = `burner_\$\{crypto\.randomUUID\(\)\}`/)
})
