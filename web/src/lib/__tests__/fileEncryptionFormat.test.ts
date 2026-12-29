// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect } from 'vitest'
import {
  FILE_CRYPTO_ABYTES,
  FILE_CRYPTO_HEADER_BYTES,
  encryptedFileSize,
  logPadSize,
  maxEncryptedFileSize,
  paddedPlaintextSize
} from '@nyx/shared'

const MB = 1024 * 1024

describe('encrypted file format sizes', () => {
  it('accounts for header, size field, padding and per-chunk secretstream tag', () => {
    expect(paddedPlaintextSize(0)).toBe(541)
    const emptyChunks = Math.ceil(541 / MB)
    expect(encryptedFileSize(0)).toBe(
      FILE_CRYPTO_HEADER_BYTES + 541 + emptyChunks * FILE_CRYPTO_ABYTES
    )

    const size = 3 * MB + 123
    const padded = paddedPlaintextSize(size)
    const chunks = Math.ceil(padded / MB)
    expect(padded).toBeGreaterThanOrEqual(size + 4)
    expect(padded).toBeLessThanOrEqual(Math.floor((size + 4) * 1.06) + 541)
    expect(encryptedFileSize(size)).toBe(
      FILE_CRYPTO_HEADER_BYTES + padded + chunks * FILE_CRYPTO_ABYTES
    )
  })

  it('pads to a 5% bucket and never shrinks small files', () => {
    expect(logPadSize(1)).toBe(541)
    expect(logPadSize(541)).toBeGreaterThanOrEqual(541)
    const large = paddedPlaintextSize(100 * MB)
    expect(large).toBeGreaterThanOrEqual(100 * MB + 4)
    expect(large).toBeLessThan((100 * MB + 4) * 1.05 + 1)
  })

  it('accepts close to 500 MB ciphertext that the old 1 KiB overhead rejected', () => {
    const maxCipher = maxEncryptedFileSize(500 * MB)
    expect(maxCipher).toBeGreaterThan(500 * MB + 1024)
  })
})
