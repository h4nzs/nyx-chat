// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const mocks = vi.hoisted(() => ({
  isImageLike: vi.fn(
    (file: File) =>
      file.type.startsWith('image/') ||
      /\.(jpe?g|png|gif|webp|avif|bmp|svg|heic|heif)$/i.test(file.name)
  ),
  sanitizeImage: vi.fn(
    async (file: File) =>
      new File([new Uint8Array(10)], file.name, { type: file.type || 'image/jpeg' })
  )
}))

vi.mock('../imageSanitizer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../imageSanitizer')>()
  return { ...actual, ...mocks }
})

import { prepareMediaForUpload } from '../mediaUpload'

function file(name: string, type: string, size = 100): File {
  return new File([new Uint8Array(size)], name, { type })
}

function fixture(name: string, type: string): File {
  const bytes = readFileSync(resolve(process.cwd(), 'src/lib/__tests__/fixtures', name))
  return new File([bytes as BlobPart], name, { type })
}

function fakeValidator() {
  return {
    sanitizeMp4: vi.fn((bytes: Uint8Array) => bytes.slice()),
    validateWebp: vi.fn()
  }
}

describe('prepareMediaForUpload', () => {
  beforeEach(() => {
    mocks.sanitizeImage.mockClear()
  })

  it('sanitizes a tiny message image with standard limits', async () => {
    const tiny = file('tiny.jpg', 'image/jpeg', 200)
    const result = await prepareMediaForUpload(tiny, { profile: 'attachment' })

    expect(result.warning).toBeNull()
    expect(mocks.sanitizeImage).toHaveBeenCalledWith(tiny, {
      maxWidthOrHeight: 1920,
      maxSizeMB: 1
    })
  })

  it('sanitizes HD images and uses the HD caps', async () => {
    const hd = file('hd.jpg', 'image/jpeg', 2_000_000)
    await prepareMediaForUpload(hd, { profile: 'attachment', isHD: true })

    expect(mocks.sanitizeImage).toHaveBeenCalledWith(hd, { maxWidthOrHeight: 4000, maxSizeMB: 10 })
  })

  it('sanitizes story images with the story profile', async () => {
    const img = file('story.jpg', 'image/jpeg')
    await prepareMediaForUpload(img, { profile: 'story' })

    expect(mocks.sanitizeImage).toHaveBeenCalledWith(img, { maxWidthOrHeight: 2048, maxSizeMB: 2 })
  })

  it('sanitizes burner images with the burner profile', async () => {
    const img = file('burner.jpg', 'image/jpeg')
    await prepareMediaForUpload(img, { profile: 'burner' })

    expect(mocks.sanitizeImage).toHaveBeenCalledWith(img, { maxWidthOrHeight: 1920, maxSizeMB: 1 })
  })

  it('still sanitizes a JPEG whose MIME type is missing', async () => {
    const noMime = file('camera.jpg', '')
    await prepareMediaForUpload(noMime, { profile: 'attachment' })

    expect(mocks.sanitizeImage).toHaveBeenCalledWith(noMime, {
      maxWidthOrHeight: 1920,
      maxSizeMB: 1
    })
  })

  it('validates and strips WebP before the image re-encode', async () => {
    const webp = fixture('meta.webp', 'image/webp')
    const validator = fakeValidator()
    const result = await prepareMediaForUpload(webp, { validator })

    expect(result.warning).toBeNull()
    expect(validator.validateWebp).toHaveBeenCalledTimes(1)
    expect(mocks.sanitizeImage).toHaveBeenCalledTimes(1)
    const passed = mocks.sanitizeImage.mock.calls[0]?.[0] as File
    const text = new TextDecoder('latin1').decode(await passed.arrayBuffer())
    expect(text).not.toContain('SECRET_EXIF')
    expect(text).not.toContain('SECRET_XMP')
  })

  it('sanitizes MP4 metadata and strips bidi characters from the filename', async () => {
    const video = new File(
      [readFileSync(resolve(process.cwd(), 'src/lib/__tests__/fixtures/meta.mp4')) as BlobPart],
      'clip\u202Egnp.mp4',
      { type: 'video/mp4' }
    )
    const validator = fakeValidator()
    const result = await prepareMediaForUpload(video, { profile: 'burner', validator })

    expect(result.warning).toBeNull()
    expect(result.file.name).toBe('clipgnp.mp4')
    expect(validator.sanitizeMp4).toHaveBeenCalledTimes(1)
    expect(mocks.sanitizeImage).not.toHaveBeenCalled()
    const input = validator.sanitizeMp4.mock.calls[0]?.[0] as Uint8Array
    expect(new TextDecoder('latin1').decode(input)).not.toContain('SECRET_TITLE')
  })

  it('rejects a non-MP4 video instead of uploading it raw', async () => {
    const video = file('clip.webm', 'video/webm', 5000)
    await expect(
      prepareMediaForUpload(video, { validator: fakeValidator() })
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_VIDEO' })
  })

  it('rejects a corrupt MP4 from the validator', async () => {
    const validator = fakeValidator()
    validator.sanitizeMp4.mockImplementation(() => {
      throw new Error('invalid')
    })
    const video = file('clip.mp4', 'video/mp4', 5000)
    await expect(prepareMediaForUpload(video, { validator })).rejects.toThrow('invalid')
  })

  it('strips PDF metadata and reports no warning', async () => {
    const pdf = fixture('meta.pdf', 'application/pdf')
    const result = await prepareMediaForUpload(pdf, { profile: 'story' })

    expect(result.warning).toBeNull()
    const text = new TextDecoder('latin1').decode(await result.file.arrayBuffer())
    expect(text).not.toMatch(/SECRET_(AUTHOR|CREATOR|PRODUCER|TITLE|XMP_CREATOR)/)
    expect(text).toContain('%PDF-1.4')
    expect(text).toContain('%%EOF')
  })

  it('strips OOXML document properties and thumbnail entries', async () => {
    const docx = fixture(
      'meta.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    )
    const result = await prepareMediaForUpload(docx)

    expect(result.warning).toBeNull()
    const text = new TextDecoder('latin1').decode(await result.file.arrayBuffer())
    expect(text).toContain('<cp:coreProperties')
    expect(text).not.toContain('SECRET_AUTHOR')
    expect(text).not.toContain('SECRET_COMPANY')
  })

  it('rejects documents it cannot sanitize', async () => {
    const rtf = file('notes.rtf', 'application/rtf', 100)
    await expect(prepareMediaForUpload(rtf)).rejects.toMatchObject({ code: 'UNSUPPORTED_DOCUMENT' })

    const badPdf = file('broken.pdf', 'application/pdf', 100)
    await expect(prepareMediaForUpload(badPdf)).rejects.toMatchObject({ code: 'INVALID_DOCUMENT' })
  })

  it('sanitizes the display filename even for files passed through untouched', async () => {
    const text = new File(['hello'], '\u202Enotes\u0000.txt', { type: 'text/plain' })
    const result = await prepareMediaForUpload(text)
    expect(result.file.name).toBe('notes.txt')
    expect(await result.file.text()).toBe('hello')
  })
})
