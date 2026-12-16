// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, afterEach } from 'vitest'
import { readImageDimensions } from '../imageDimensions'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('readImageDimensions', () => {
  it('empty URL → null without touching the DOM', async () => {
    await expect(readImageDimensions('')).resolves.toBeNull()
  })

  it('image that fails to load → null', async () => {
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

  it('image that never finishes → null after timeout', async () => {
    class HangImage {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      decoding = ''
      set src(_value: string) {}
    }
    vi.stubGlobal('Image', HangImage)

    await expect(readImageDimensions('blob:hang', 10)).resolves.toBeNull()
  })

  it('image loaded → intrinsic size', async () => {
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
