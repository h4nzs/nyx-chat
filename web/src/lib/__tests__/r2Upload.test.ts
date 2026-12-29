// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi } from 'vitest'

vi.mock('../api', () => ({
  api: vi.fn(),
  ApiError: class ApiError extends Error {
    constructor(
      public status: number,
      message: string
    ) {
      super(message)
    }
  }
}))
vi.mock('../opfsStorage', () => ({
  releaseOpfsTempBlob: vi.fn(async () => {})
}))

import { sha256Blob } from '../r2'

describe('upload checksum', () => {
  it('hashes a blob in chunks with the standard SHA-256 digest', async () => {
    expect(await sha256Blob(new Blob(['abc']))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    )
    expect(await sha256Blob(new Blob([]))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    )
  })

  it('stops when the abort signal is already set', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(
      sha256Blob(new Blob(['abc']), { signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' })
  })
})
