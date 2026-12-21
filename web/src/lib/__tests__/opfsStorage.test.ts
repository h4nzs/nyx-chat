// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { listEncryptedFromOPFS, replaceEncryptedOPFS } from '../opfsStorage'

let failWriteName: string | null = null

class FakeFileHandle {
  readonly kind = 'file' as const
  bytes = new Uint8Array()

  constructor(
    readonly name: string,
    private readonly failOnWrite: () => boolean
  ) {}

  async createWritable() {
    if (this.failOnWrite()) throw new Error('OPFS write failed')
    let pending: Uint8Array<ArrayBufferLike> | null = null
    return {
      write: async (data: Uint8Array | string | Blob | ArrayBuffer) => {
        if (typeof data === 'string') {
          pending = new TextEncoder().encode(data)
        } else if (data instanceof Blob) {
          pending = new Uint8Array(await data.arrayBuffer())
        } else if (data instanceof Uint8Array) {
          pending = new Uint8Array(data)
        } else {
          pending = new Uint8Array(data)
        }
      },
      close: async () => {
        if (pending) this.bytes = new Uint8Array(pending)
      }
    }
  }

  async getFile() {
    return new File([this.bytes as BlobPart], this.name)
  }
}

class FakeDirHandle {
  readonly kind = 'directory' as const
  readonly children = new Map<string, FakeFileHandle | FakeDirHandle>()

  constructor(readonly name: string) {}

  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FakeDirHandle> {
    const existing = this.children.get(name)
    if (existing instanceof FakeDirHandle) return existing
    if (existing) throw new Error('Not a directory')
    if (!options?.create) {
      const error = new Error('Not found')
      error.name = 'NotFoundError'
      throw error
    }
    const child = new FakeDirHandle(name)
    this.children.set(name, child)
    return child
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<FakeFileHandle> {
    const existing = this.children.get(name)
    if (existing instanceof FakeFileHandle) return existing
    if (existing) throw new Error('Not a file')
    if (!options?.create) {
      const error = new Error('Not found')
      error.name = 'NotFoundError'
      throw error
    }
    const child = new FakeFileHandle(name, () => failWriteName === name)
    this.children.set(name, child)
    return child
  }

  async removeEntry(name: string, options?: { recursive?: boolean }): Promise<void> {
    const existing = this.children.get(name)
    if (!existing) {
      const error = new Error('Not found')
      error.name = 'NotFoundError'
      throw error
    }
    if (existing instanceof FakeDirHandle && !options?.recursive) {
      throw new Error('Directory not empty')
    }
    this.children.delete(name)
  }

  async *[Symbol.asyncIterator](): AsyncIterableIterator<[string, FakeFileHandle | FakeDirHandle]> {
    yield* this.children.entries()
  }
}

let root: FakeDirHandle

beforeEach(() => {
  failWriteName = null
  root = new FakeDirHandle('root')
  vi.stubGlobal('navigator', {
    storage: { getDirectory: async () => root }
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('OPFS attachment staging', () => {
  it('keeps the old cache when a staged write fails midway', async () => {
    await replaceEncryptedOPFS([{ id: 'old', data: new Uint8Array([1, 2, 3]) }])

    failWriteName = 'new2'
    await expect(
      replaceEncryptedOPFS([
        { id: 'new1', data: new Uint8Array([4]) },
        { id: 'new2', data: new Uint8Array([5]) }
      ])
    ).rejects.toThrow('OPFS write failed')

    const files = await listEncryptedFromOPFS()
    expect(files.map((file) => file.id)).toEqual(['old'])
    expect(Array.from(files[0]!.data)).toEqual([1, 2, 3])
  })

  it('replaces the full cache only after every staged write succeeds', async () => {
    await replaceEncryptedOPFS([{ id: 'old', data: new Uint8Array([1, 2, 3]) }])
    await replaceEncryptedOPFS([
      { id: 'new1', data: new Uint8Array([4]) },
      { id: 'new2', data: new Uint8Array([5]) }
    ])

    const files = await listEncryptedFromOPFS()
    expect(files.map((file) => file.id)).toEqual(['new1', 'new2'])
    expect(files.map((file) => Array.from(file.data))).toEqual([[4], [5]])
  })
})
