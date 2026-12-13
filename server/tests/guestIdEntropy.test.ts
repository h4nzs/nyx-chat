// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const source = readFileSync(
  fileURLToPath(new URL('../src/routes/auth.ts', import.meta.url)),
  'utf8',
)

test('tidak ada id guest/perangkat yang dipotong jadi 32 bit', () => {
  assert.doesNotMatch(
    source,
    /randomUUID\(\)\.substring\(\s*0\s*,\s*8\s*\)/,
    'id guest tidak boleh dipotong ke 8 karakter hex',
  )
})

test('guestId & guestDeviceId memakai UUID penuh', () => {
  assert.match(source, /const guestId = `guest_\$\{crypto\.randomUUID\(\)\}`/)
  assert.match(source, /const guestDeviceId = `burner_\$\{crypto\.randomUUID\(\)\}`/)
})
