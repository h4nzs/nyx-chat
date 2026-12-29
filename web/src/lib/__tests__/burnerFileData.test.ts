// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect } from 'vitest'
import { extractBurnerFileData } from '../burnerFileData'

const guestSchema = {
  type: 'file',
  text: '',
  fileUrl: 'https://storage.nyx.example/burner/abc.png',
  fileName: 'photo.png',
  fileType: 'image/png',
  fileSize: 70,
  fileKey: 'JwZRo6PWJs3DXGX-9fIhnUfrKJsNjiBKWqP_BIYiRWM'
}

const hostSchema = {
  type: 'file',
  url: 'https://storage.nyx.example/burner/abc.png',
  key: 'JwZRo6PWJs3DXGX-9fIhnUfrKJsNjiBKWqP_BIYiRWM',
  name: 'photo.png',
  size: 70,
  mimeType: 'image/png'
}

describe('extractBurnerFileData', () => {
  it('reads metadata from the guest schema (fileUrl/fileKey/fileName/...)', () => {
    expect(extractBurnerFileData(guestSchema)).toEqual({
      fileUrl: guestSchema.fileUrl,
      fileName: guestSchema.fileName,
      fileType: guestSchema.fileType,
      fileSize: guestSchema.fileSize,
      fileKey: guestSchema.fileKey
    })
  })

  it('reads metadata from the host schema (url/key/name/size/mimeType)', () => {
    expect(extractBurnerFileData(hostSchema)).toEqual({
      fileUrl: hostSchema.url,
      fileName: hostSchema.name,
      fileType: hostSchema.mimeType,
      fileSize: hostSchema.size,
      fileKey: hostSchema.key
    })
  })

  it('returns an empty object if not a file (no url or key)', () => {
    expect(extractBurnerFileData({ type: 'file', name: 'x' })).toEqual({})
    expect(extractBurnerFileData({ type: 'text', content: 'halo' })).toEqual({})
  })

  it('prefers the guest schema when both exist', () => {
    expect(
      extractBurnerFileData({
        ...hostSchema,
        fileUrl: 'https://storage.nyx.example/burner/guest.png',
        fileKey: 'guest-key'
      })
    ).toEqual({
      fileUrl: 'https://storage.nyx.example/burner/guest.png',
      fileKey: 'guest-key',
      fileName: hostSchema.name,
      fileType: hostSchema.mimeType,
      fileSize: hostSchema.size
    })
  })

  it('drops unsafe URLs and falls back unknown MIME types', () => {
    expect(
      extractBurnerFileData({
        ...guestSchema,
        fileUrl: ['javascript', 'alert(1)'].join(':'),
        fileType: 'text/html'
      })
    ).toEqual({})
    const safe = extractBurnerFileData({ ...guestSchema, fileType: 'text/html' })
    expect(safe.fileType).toBe('application/octet-stream')
  })
})
