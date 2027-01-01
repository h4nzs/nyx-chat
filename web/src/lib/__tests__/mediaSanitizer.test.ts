// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  createWasmValidator,
  sanitizeDocument,
  sanitizeMp4Video,
  sanitizeWebpImage,
  stripMp4Metadata,
  stripWebpMetadata,
  type MediaValidator
} from '../mediaSanitizer'

const WASM_PATH = resolve(process.cwd(), '../packages/mediasan-wasm/dist/mediasan.wasm')
const WASM_BYTES = readFileSync(WASM_PATH)

let cached: MediaValidator | null = null

async function validator(): Promise<MediaValidator> {
  if (!cached) {
    const { instance } = await WebAssembly.instantiate(WASM_BYTES, {})
    cached = createWasmValidator(
      instance.exports as unknown as Parameters<typeof createWasmValidator>[0]
    )
  }
  return cached
}

function fixture(name: string, type: string, fileName = name): File {
  const bytes = readFileSync(resolve(process.cwd(), 'src/lib/__tests__/fixtures', name))
  return new File([bytes as BlobPart], fileName, { type })
}

function latin1(bytes: Uint8Array): string {
  return new TextDecoder('latin1').decode(bytes)
}

function makeSimpleZip(options: {
  flags?: number
  entryComment?: string
  comment?: string
}): Uint8Array {
  const encoder = new TextEncoder()
  const name = encoder.encode('word/document.xml')
  const data = encoder.encode('<w:document>body</w:document>')
  const entryComment = encoder.encode(options.entryComment ?? '')
  const comment = encoder.encode(options.comment ?? '')
  const flags = options.flags ?? 0
  const local = new Uint8Array(30 + name.length + data.length)
  const localView = new DataView(local.buffer)
  localView.setUint32(0, 0x04034b50, true)
  localView.setUint16(4, 20, true)
  localView.setUint16(6, flags, true)
  localView.setUint32(18, data.length, true)
  localView.setUint32(22, data.length, true)
  localView.setUint16(26, name.length, true)
  local.set(name, 30)
  local.set(data, 30 + name.length)
  const central = new Uint8Array(46 + name.length + entryComment.length)
  const centralView = new DataView(central.buffer)
  centralView.setUint32(0, 0x02014b50, true)
  centralView.setUint16(4, 20, true)
  centralView.setUint16(6, 20, true)
  centralView.setUint16(8, flags, true)
  centralView.setUint32(20, data.length, true)
  centralView.setUint32(24, data.length, true)
  centralView.setUint16(28, name.length, true)
  centralView.setUint16(32, entryComment.length, true)
  central.set(name, 46)
  central.set(entryComment, 46 + name.length)
  const eocd = new Uint8Array(22 + comment.length)
  const eocdView = new DataView(eocd.buffer)
  eocdView.setUint32(0, 0x06054b50, true)
  eocdView.setUint16(8, 1, true)
  eocdView.setUint16(10, 1, true)
  eocdView.setUint32(12, central.length, true)
  eocdView.setUint32(16, local.length, true)
  eocdView.setUint16(20, comment.length, true)
  eocd.set(comment, 22)
  const out = new Uint8Array(local.length + central.length + eocd.length)
  out.set(local, 0)
  out.set(central, local.length)
  out.set(eocd, local.length + central.length)
  return out
}

function makeZip64Document(): Uint8Array {
  const encoder = new TextEncoder()
  const entries = [
    {
      name: 'docProps/core.xml',
      data: encoder.encode(
        '<cp:coreProperties><dc:creator>SECRET_AUTHOR</dc:creator></cp:coreProperties>'
      )
    },
    { name: 'word/document.xml', data: encoder.encode('<w:document>body</w:document>') }
  ]
  const locals: Uint8Array[] = []
  const centrals: Uint8Array[] = []
  let offset = 0
  for (const entry of entries) {
    const name = encoder.encode(entry.name)
    const localOffset = offset
    const local = new Uint8Array(30 + name.length + entry.data.length)
    const localView = new DataView(local.buffer)
    localView.setUint32(0, 0x04034b50, true)
    localView.setUint16(4, 20, true)
    localView.setUint16(8, 0, true)
    localView.setUint32(18, entry.data.length, true)
    localView.setUint32(22, entry.data.length, true)
    localView.setUint16(26, name.length, true)
    local.set(name, 30)
    local.set(entry.data, 30 + name.length)
    locals.push(local)
    offset += local.length

    const extra = 4 + 24
    const central = new Uint8Array(46 + name.length + extra)
    const view = new DataView(central.buffer)
    view.setUint32(0, 0x02014b50, true)
    view.setUint16(4, 45, true)
    view.setUint16(6, 45, true)
    view.setUint16(8, 0, true)
    view.setUint16(10, 0, true)
    view.setUint32(20, 0xffffffff, true)
    view.setUint32(24, 0xffffffff, true)
    view.setUint16(28, name.length, true)
    view.setUint16(30, extra, true)
    view.setUint32(42, 0xffffffff, true)
    central.set(name, 46)
    const extraStart = 46 + name.length
    view.setUint16(extraStart, 0x0001, true)
    view.setUint16(extraStart + 2, 24, true)
    view.setBigUint64(extraStart + 4, BigInt(entry.data.length), true)
    view.setBigUint64(extraStart + 12, BigInt(entry.data.length), true)
    view.setBigUint64(extraStart + 20, BigInt(localOffset), true)
    centrals.push(central)
  }
  const centralOffset = offset
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0)
  const zip64Offset = centralOffset + centralSize
  const zip64 = new Uint8Array(56 + 20 + 22)
  const zView = new DataView(zip64.buffer)
  zView.setUint32(0, 0x06064b50, true)
  zView.setBigUint64(4, 44n, true)
  zView.setUint16(12, 45, true)
  zView.setUint16(14, 45, true)
  zView.setBigUint64(24, BigInt(entries.length), true)
  zView.setBigUint64(32, BigInt(entries.length), true)
  zView.setBigUint64(40, BigInt(centralSize), true)
  zView.setBigUint64(48, BigInt(centralOffset), true)
  const locator = 56
  zView.setUint32(locator, 0x07064b50, true)
  zView.setBigUint64(locator + 8, BigInt(zip64Offset), true)
  const eocd = locator + 20
  zView.setUint32(eocd, 0x06054b50, true)
  zView.setUint16(eocd + 8, 0xffff, true)
  zView.setUint16(eocd + 10, 0xffff, true)
  zView.setUint32(eocd + 12, 0xffffffff, true)
  zView.setUint32(eocd + 16, 0xffffffff, true)
  const parts = [...locals, ...centrals, zip64]
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let cursor = 0
  for (const part of parts) {
    out.set(part, cursor)
    cursor += part.length
  }
  return out
}

function makeStreamingZip(): Uint8Array {
  const encoder = new TextEncoder()
  const entries = [
    {
      name: 'docProps/core.xml',
      data: encoder.encode(
        '<cp:coreProperties><dc:creator>SECRET_AUTHOR</dc:creator></cp:coreProperties>'
      )
    },
    { name: 'word/document.xml', data: encoder.encode('<w:document>body</w:document>') }
  ]
  const locals: Uint8Array[] = []
  const centrals: Uint8Array[] = []
  const offsets: number[] = []
  let offset = 0
  for (const entry of entries) {
    const name = encoder.encode(entry.name)
    offsets.push(offset)
    const local = new Uint8Array(30 + name.length + entry.data.length + 16)
    const localView = new DataView(local.buffer)
    localView.setUint32(0, 0x04034b50, true)
    localView.setUint16(4, 20, true)
    localView.setUint16(6, 0x0008, true)
    localView.setUint16(8, 0, true)
    localView.setUint16(26, name.length, true)
    local.set(name, 30)
    local.set(entry.data, 30 + name.length)
    const descriptor = 30 + name.length + entry.data.length
    localView.setUint32(descriptor, 0x08074b50, true)
    localView.setUint32(descriptor + 8, entry.data.length, true)
    localView.setUint32(descriptor + 12, entry.data.length, true)
    locals.push(local)
    offset += local.length
  }
  for (const [index, entry] of entries.entries()) {
    const name = encoder.encode(entry.name)
    const central = new Uint8Array(46 + name.length)
    const view = new DataView(central.buffer)
    view.setUint32(0, 0x02014b50, true)
    view.setUint16(4, 20, true)
    view.setUint16(6, 20, true)
    view.setUint16(8, 0x0008, true)
    view.setUint16(10, 0, true)
    view.setUint32(20, entry.data.length, true)
    view.setUint32(24, entry.data.length, true)
    view.setUint16(28, name.length, true)
    view.setUint32(42, offsets[index]!, true)
    central.set(name, 46)
    centrals.push(central)
  }
  const centralOffset = offset
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0)
  const eocd = new Uint8Array(22)
  const eocdView = new DataView(eocd.buffer)
  eocdView.setUint32(0, 0x06054b50, true)
  eocdView.setUint16(8, entries.length, true)
  eocdView.setUint16(10, entries.length, true)
  eocdView.setUint32(12, centralSize, true)
  eocdView.setUint32(16, centralOffset, true)
  const parts = [...locals, ...centrals, eocd]
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let cursor = 0
  for (const part of parts) {
    out.set(part, cursor)
    cursor += part.length
  }
  return out
}

describe('media sanitizer WASM', () => {
  it('loads the committed raw module with no imports', () => {
    const module = new WebAssembly.Module(WASM_BYTES)
    expect(WebAssembly.Module.imports(module)).toEqual([])
    expect(WebAssembly.Module.exports(module).map((entry) => entry.name)).toContain(
      'mediasan_mp4_sanitize'
    )
  })

  it('strips MP4 user-data metadata and validates the result with mp4san', async () => {
    const input = fixture('meta.mp4', 'video/mp4')
    const bytes = new Uint8Array(await input.arrayBuffer())
    const stripped = stripMp4Metadata(bytes)
    expect(latin1(stripped)).not.toContain('SECRET_TITLE')
    expect(latin1(stripped)).not.toContain('SECRET_COMMENT')

    const result = await sanitizeMp4Video(input, await validator())
    const out = new Uint8Array(await result.arrayBuffer())
    expect(result.type).toBe('video/mp4')
    expect(latin1(out)).not.toMatch(/SECRET_(TITLE|COMMENT)|Lavf63/)
    expect(out.length).toBeGreaterThan(0)
    // Re-running the sanitizer on its own output must succeed.
    await expect(
      sanitizeMp4Video(
        new File([out as BlobPart], 'clean.mp4', { type: 'video/mp4' }),
        await validator()
      )
    ).resolves.toBeInstanceOf(File)
  })

  it('rejects invalid MP4 data', async () => {
    const bad = new File([new Uint8Array([1, 2, 3, 4])], 'bad.mp4', { type: 'video/mp4' })
    await expect(sanitizeMp4Video(bad, await validator())).rejects.toMatchObject({
      code: 'INVALID_VIDEO'
    })
  })

  it('strips WebP EXIF/XMP chunks and validates the result with webpsan', async () => {
    const input = fixture('meta.webp', 'image/webp')
    const bytes = new Uint8Array(await input.arrayBuffer())
    const stripped = stripWebpMetadata(bytes)
    expect(latin1(stripped)).not.toContain('EXIF')
    expect(latin1(stripped)).not.toContain('SECRET_EXIF')
    expect(latin1(stripped)).not.toContain('SECRET_XMP')
    expect(stripped.subarray(0, 4)).toEqual(new Uint8Array([0x52, 0x49, 0x46, 0x46]))
    expect(stripped.subarray(8, 12)).toEqual(new Uint8Array([0x57, 0x45, 0x42, 0x50]))

    const result = await sanitizeWebpImage(input, await validator())
    const out = new Uint8Array(await result.arrayBuffer())
    expect(result.type).toBe('image/webp')
    expect(latin1(out)).not.toContain('SECRET_EXIF')
    expect(latin1(out)).not.toContain('SECRET_XMP')
    expect(() => cached!.validateWebp(out)).not.toThrow()
  })

  it('rejects invalid WebP data', async () => {
    const bad = new File([new Uint8Array([0x52, 0x49, 0x46, 0x46])], 'bad.webp', {
      type: 'image/webp'
    })
    await expect(sanitizeWebpImage(bad, await validator())).rejects.toMatchObject({
      code: 'INVALID_WEBP'
    })
  })
})

describe('document sanitizer', () => {
  it('rejects PDFs whose metadata lives in compressed streams or object streams', async () => {
    const compressed = `%PDF-1.5\n1 0 obj\n<< /Type /Metadata /Subtype /XML /Filter /FlateDecode /Length 8 >>\nstream\nSECRET\nendstream\nendobj\n%%EOF\n`
    await expect(
      sanitizeDocument(new File([compressed], 'compressed.pdf', { type: 'application/pdf' }))
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_DOCUMENT' })

    const objectStream = `%PDF-1.5\n1 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Length 6 >>\nstream\nSECRET\nendstream\nendobj\n%%EOF\n`
    await expect(
      sanitizeDocument(new File([objectStream], 'objstm.pdf', { type: 'application/pdf' }))
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_DOCUMENT' })
  })

  it('accepts ZIP64 documents with sentinel sizes and offsets', async () => {
    const input = new File([makeZip64Document() as BlobPart], 'zip64.docx', {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    })
    const result = await sanitizeDocument(input)
    const text = latin1(new Uint8Array(await result.arrayBuffer()))
    expect(text).not.toContain('SECRET_AUTHOR')
    expect(text).toContain('<cp:coreProperties')
    expect(text).toContain('word/document.xml')
  })

  it('accepts streaming ZIP documents with data descriptor flag bit 3', async () => {
    const input = new File([makeStreamingZip() as BlobPart], 'stream.docx', {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    })
    const result = await sanitizeDocument(input)
    const text = latin1(new Uint8Array(await result.arrayBuffer()))
    expect(text).not.toContain('SECRET_AUTHOR')
    expect(text).toContain('<cp:coreProperties')
    expect(text).toContain('word/document.xml')
    const view = new DataView(await result.arrayBuffer())
    expect(view.getUint16(6, true) & 0x08).toBe(0)
  })

  it('clears PDF Info fields, the Metadata reference, and XMP metadata in place', async () => {
    const result = await sanitizeDocument(fixture('meta.pdf', 'application/pdf'))
    const text = latin1(new Uint8Array(await result.arrayBuffer()))
    expect(text).not.toMatch(/SECRET_(AUTHOR|CREATOR|PRODUCER|TITLE|XMP_CREATOR)/)
    expect(text).toContain('%PDF-1.4')
    expect(text).toContain('%%EOF')
  })

  it('clears nested PDF literal strings and uncompressed custom metadata streams', async () => {
    const nested = new File(
      [
        '%PDF-1.4\n1 0 obj\n<< /Author (Alice (work) SECRET_NESTED) /Title (Public) >>\nendobj\n%%EOF\n'
      ],
      'nested.pdf',
      { type: 'application/pdf' }
    )
    const nestedText = latin1(new Uint8Array(await (await sanitizeDocument(nested)).arrayBuffer()))
    expect(nestedText).not.toContain('SECRET_NESTED')
    expect(nestedText).not.toContain('Alice')
    expect(nestedText).toContain('%PDF-1.4')

    const customMetadata = new File(
      [
        '%PDF-1.4\n1 0 obj\n<< /Type /Metadata /Subtype /XML /Length 34 >>\nstream\n<custom>SECRET_CUSTOM</custom>\nendstream\nendobj\n%%EOF\n'
      ],
      'custom.pdf',
      { type: 'application/pdf' }
    )
    const customText = latin1(
      new Uint8Array(await (await sanitizeDocument(customMetadata)).arrayBuffer())
    )
    expect(customText).not.toContain('SECRET_CUSTOM')
    expect(customText).toContain('stream')
    expect(customText).toContain('endstream')
  })

  it('drops zip entry and archive comments and rejects encrypted entries', async () => {
    const commented = new File(
      [
        makeSimpleZip({
          entryComment: 'SECRET_ENTRY_COMMENT',
          comment: 'SECRET_ARCHIVE_COMMENT'
        }) as BlobPart
      ],
      'comments.docx',
      { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }
    )
    const text = latin1(new Uint8Array(await (await sanitizeDocument(commented)).arrayBuffer()))
    expect(text).not.toContain('SECRET_ENTRY_COMMENT')
    expect(text).not.toContain('SECRET_ARCHIVE_COMMENT')
    expect(text).toContain('word/document.xml')

    const encrypted = new File([makeSimpleZip({ flags: 1 }) as BlobPart], 'encrypted.docx', {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    })
    await expect(sanitizeDocument(encrypted)).rejects.toMatchObject({
      code: 'UNSUPPORTED_DOCUMENT'
    })
  })

  it('replaces OOXML document properties and drops thumbnails', async () => {
    const result = await sanitizeDocument(
      fixture(
        'meta.docx',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      )
    )
    const text = latin1(new Uint8Array(await result.arrayBuffer()))
    expect(text).toContain('<cp:coreProperties')
    expect(text).toContain(
      '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"/>'
    )
    expect(text).not.toContain('SECRET_AUTHOR')
    expect(text).not.toContain('SECRET_COMPANY')
    expect(text).toContain('word/document.xml')
  })

  it('rejects unsupported and malformed documents', async () => {
    await expect(
      sanitizeDocument(new File(['{\\rtf1 hello}'], 'notes.rtf', { type: 'application/rtf' }))
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_DOCUMENT' })
    await expect(
      sanitizeDocument(new File(['not a pdf'], 'broken.pdf', { type: 'application/pdf' }))
    ).rejects.toMatchObject({ code: 'INVALID_DOCUMENT' })
    await expect(
      sanitizeDocument(new File(['not a zip'], 'broken.docx', { type: 'application/zip' }))
    ).rejects.toMatchObject({ code: 'INVALID_DOCUMENT' })
  })

  it('sanitizes bidi/control characters in names returned by document sanitizer', async () => {
    const result = await sanitizeDocument(fixture('meta.pdf', 'application/pdf', 'cv\u202Egnp.pdf'))
    expect(result.name).toBe('cvgnp.pdf')
  })
})
