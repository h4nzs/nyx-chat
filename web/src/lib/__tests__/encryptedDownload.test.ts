// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, afterEach } from 'vitest'
import { LIMITS, encryptedFileSize, maxEncryptedFileSize } from '@nyx/shared'
import { fetchEncryptedBlob, maxCiphertextBytesForFileSize } from '../encryptedDownload'

afterEach(() => vi.unstubAllGlobals())

describe('encrypted download helper', () => {
  it('uses known metadata size and falls back to the folder cap for invalid sizes', () => {
    expect(maxCiphertextBytesForFileSize(4096)).toBe(encryptedFileSize(4096))
    expect(maxCiphertextBytesForFileSize(undefined)).toBe(
      maxEncryptedFileSize(LIMITS.FILE_UPLOAD.FREE)
    )
    expect(maxCiphertextBytesForFileSize(-1)).toBe(maxEncryptedFileSize(LIMITS.FILE_UPLOAD.FREE))
  })

  it('rejects a Content-Length above the cap before reading the body', async () => {
    const cancel = vi.fn(async () => {})
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': '100' }),
        body: { cancel },
        blob: async () => new Blob([new Uint8Array(100)])
      }))
    )

    await expect(fetchEncryptedBlob('https://cdn/file', { maxBytes: 50 })).rejects.toThrow(
      'File exceeds the allowed size'
    )
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('stops a chunked stream once bytes exceed the cap', async () => {
    const encoder = new TextEncoder()
    const chunks = [encoder.encode('12345'), encoder.encode('67890')]
    let index = 0
    const reader = {
      read: async () => {
        if (index >= chunks.length) return { done: true, value: undefined }
        return { done: false, value: chunks[index++]! }
      },
      cancel: vi.fn(async () => {})
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: { getReader: () => reader }
      }))
    )

    await expect(fetchEncryptedBlob('https://cdn/file', { maxBytes: 8 })).rejects.toThrow(
      'File exceeds the allowed size'
    )
    expect(reader.cancel).toHaveBeenCalledTimes(1)
  })

  it('returns a Blob for a stream inside the cap and reports progress', async () => {
    const encoder = new TextEncoder()
    const chunks = [encoder.encode('hello'), encoder.encode(' world')]
    let index = 0
    const reader = {
      read: async () => {
        if (index >= chunks.length) return { done: true, value: undefined }
        return { done: false, value: chunks[index++]! }
      },
      cancel: vi.fn(async () => {})
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: { getReader: () => reader }
      }))
    )
    const progress: number[] = []

    const blob = await fetchEncryptedBlob('https://cdn/file', {
      maxBytes: 20,
      onProgress: (loaded) => progress.push(loaded)
    })

    expect(await blob.text()).toBe('hello world')
    expect(progress).toEqual([5, 11])
  })

  it('rejects with AbortError when the signal is aborted during streaming', async () => {
    const controller = new AbortController()
    const reader = {
      read: async () => {
        controller.abort()
        return { done: false, value: new Uint8Array([1]) }
      },
      cancel: vi.fn(async () => {})
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: { getReader: () => reader }
      }))
    )

    await expect(
      fetchEncryptedBlob('https://cdn/file', { maxBytes: 20, signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(reader.cancel).toHaveBeenCalled()
  })
})
