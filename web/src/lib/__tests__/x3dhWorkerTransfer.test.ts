// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

describe('X3DH recipient worker transfer guard', () => {
  const proxySource = readFileSync(resolve(process.cwd(), 'src/lib/crypto-worker-proxy.ts'), 'utf8')

  it('keeps the initiator ciphertexts buffer alive for the fallback decrypt', () => {
    expect(proxySource).not.toContain('payload.initiatorCiphertexts.buffer')
  })
})
