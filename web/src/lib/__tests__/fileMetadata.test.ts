// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect } from 'vitest'
import {
  DEFAULT_FILE_MIME_TYPE,
  inferFileMimeTypeFromName,
  isSafeAttachmentUrl,
  isSafeMetadataSize,
  normalizeFileMimeType,
  resolveFileMimeType
} from '../fileMetadata'
import { isFileMetadata } from '../../utils/typeGuards'

describe('file metadata validation', () => {
  it('keeps RFC 6838 allowlisted MIME types and drops parameters', () => {
    expect(normalizeFileMimeType('image/jpeg')).toBe('image/jpeg')
    expect(normalizeFileMimeType(' IMAGE/PNG; charset=utf-8')).toBe('image/png')
    expect(normalizeFileMimeType('image/jpg')).toBe('image/jpeg')
    expect(normalizeFileMimeType('application/pdf')).toBe('application/pdf')
  })

  it('falls back to octet-stream for invalid or non-inline types', () => {
    expect(normalizeFileMimeType('text/html')).toBe(DEFAULT_FILE_MIME_TYPE)
    expect(normalizeFileMimeType('application/javascript')).toBe(DEFAULT_FILE_MIME_TYPE)
    expect(normalizeFileMimeType('image/svg+xml"><script>')).toBe(DEFAULT_FILE_MIME_TYPE)
    expect(normalizeFileMimeType('not a mime')).toBe(DEFAULT_FILE_MIME_TYPE)
    expect(normalizeFileMimeType(undefined)).toBe(DEFAULT_FILE_MIME_TYPE)
  })

  it('resolves missing MIME from a known filename extension', () => {
    expect(resolveFileMimeType(undefined, 'photo.JPG')).toBe('image/jpeg')
    expect(resolveFileMimeType('', 'clip.mp4')).toBe('video/mp4')
    expect(resolveFileMimeType('text/html', 'photo.jpg')).toBe(DEFAULT_FILE_MIME_TYPE)
    expect(inferFileMimeTypeFromName('archive.zip')).toBe(DEFAULT_FILE_MIME_TYPE)
  })

  it('rejects unsafe attachment URLs and out-of-range sizes', () => {
    const scriptUrl = ['javascript', 'alert(1)'].join(':')
    expect(isSafeAttachmentUrl('https://cdn.example/attachments/a')).toBe(true)
    expect(isSafeAttachmentUrl('/media/a')).toBe(true)
    expect(isSafeAttachmentUrl('//evil.example/a')).toBe(false)
    expect(isSafeAttachmentUrl(scriptUrl)).toBe(false)
    expect(isSafeAttachmentUrl('https://cdn.example/\n')).toBe(false)
    expect(isSafeMetadataSize(0)).toBe(true)
    expect(isSafeMetadataSize(1024)).toBe(true)
    expect(isSafeMetadataSize(-1)).toBe(false)
    expect(isSafeMetadataSize(1024.5)).toBe(false)
    expect(isSafeMetadataSize(Number.MAX_SAFE_INTEGER)).toBe(false)
  })

  it('isFileMetadata rejects malformed fields but accepts a valid attachment', () => {
    const valid = {
      type: 'file',
      url: 'https://cdn.example/attachments/a',
      key: 'k',
      keyToken: 't',
      name: 'photo.jpg',
      size: 42,
      mimeType: 'image/jpeg'
    }
    expect(isFileMetadata(valid)).toBe(true)
    expect(isFileMetadata({ ...valid, url: ['javascript', 'alert(1)'].join(':') })).toBe(false)
    expect(isFileMetadata({ ...valid, size: -1 })).toBe(false)
    expect(isFileMetadata({ ...valid, keyToken: 7 })).toBe(false)
    expect(isFileMetadata({ ...valid, name: 'x'.repeat(600) })).toBe(false)
  })
})
