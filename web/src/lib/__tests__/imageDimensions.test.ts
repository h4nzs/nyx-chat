// Copyright (c) 2026 [han]. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, afterEach } from 'vitest'
import { readImageDimensions } from '../imageDimensions'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('readImageDimensions', () => {
  it('URL kosong → null tanpa menyentuh DOM', async () => {
    await expect(readImageDimensions('')).resolves.toBeNull()
  })

  it('gambar yang gagal dimuat → null', async () => {
    class FakeImage {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      decoding = ''
      set src(_value: string) {
        queueMicrotask(() => this.onerror?.())
      }
    }
    vi.stubGlobal('Image', FakeImage)

    await expect(readImageDimensions('blob:broken')).resolves.toBeNull()
  })

  it('gambar yang tidak pernah selesai → null setelah timeout', async () => {
    class HangImage {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      decoding = ''
      set src(_value: string) {}
    }
    vi.stubGlobal('Image', HangImage)

    await expect(readImageDimensions('blob:hang', 10)).resolves.toBeNull()
  })

  it('gambar termuat → ukuran intrinsik', async () => {
    class FakeImage {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      decoding = ''
      naturalWidth = 640
      naturalHeight = 480
      set src(_value: string) {
        queueMicrotask(() => this.onload?.())
      }
    }
    vi.stubGlobal('Image', FakeImage)

    await expect(readImageDimensions('blob:ok')).resolves.toEqual({ width: 640, height: 480 })
  })
})
