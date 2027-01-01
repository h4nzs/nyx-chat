// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { MediaSanitizationError } from './imageSanitizer'
import { sanitizeDisplayFilename } from './fileUtils'

const MAX_INPUT = 512 * 1024 * 1024

interface MediasanExports {
  memory: WebAssembly.Memory
  mediasan_reserve(len: number): number
  mediasan_input_ptr(): number
  mediasan_mp4_sanitize(len: number): number
  mediasan_webp_validate(len: number): number
  mediasan_out_ptr(): number
  mediasan_out_len(): number
  mediasan_has_metadata(): number
  mediasan_data_offset(): number
  mediasan_data_len(): number
}

export interface MediaValidator {
  /** Validate MP4 and return the metadata-stripped, streamable file. */
  sanitizeMp4(input: Uint8Array): Uint8Array
  /** Validate WebP structure; throw on invalid input. */
  validateWebp(input: Uint8Array): void
}

export function createWasmValidator(exports: MediasanExports): MediaValidator {
  const load = (input: Uint8Array): void => {
    if (input.length === 0 || input.length > MAX_INPUT) {
      throw new MediaSanitizationError('INVALID_MEDIA_SIZE')
    }
    if (exports.mediasan_reserve(input.length) !== 0) {
      throw new MediaSanitizationError('MEDIA_RESERVE_FAILED')
    }
    const ptr = exports.mediasan_input_ptr()
    new Uint8Array(exports.memory.buffer, ptr, input.length).set(input)
  }

  return {
    sanitizeMp4(input) {
      load(input)
      if (exports.mediasan_mp4_sanitize(input.length) !== 0) {
        throw new MediaSanitizationError('INVALID_VIDEO')
      }
      if (exports.mediasan_has_metadata() === 0) return input.slice()
      const metadata = new Uint8Array(
        exports.memory.buffer,
        exports.mediasan_out_ptr(),
        exports.mediasan_out_len()
      ).slice()
      const offset = exports.mediasan_data_offset()
      const length = exports.mediasan_data_len()
      if (offset + length > input.length) {
        throw new MediaSanitizationError('INVALID_VIDEO')
      }
      const out = new Uint8Array(metadata.length + length)
      out.set(metadata, 0)
      out.set(input.subarray(offset, offset + length), metadata.length)
      return out
    },

    validateWebp(input) {
      load(input)
      if (exports.mediasan_webp_validate(input.length) !== 0) {
        throw new MediaSanitizationError('INVALID_WEBP')
      }
    }
  }
}

let validatorPromise: Promise<MediaValidator> | null = null

async function loadDefaultValidator(): Promise<MediaValidator> {
  if (!validatorPromise) {
    validatorPromise = (async () => {
      const { default: wasmUrl } =
        await import('../../../packages/mediasan-wasm/dist/mediasan.wasm?url')
      const response = await fetch(wasmUrl)
      if (!response.ok) throw new MediaSanitizationError('MEDIASAN_WASM_UNAVAILABLE')
      const bytes = await response.arrayBuffer()
      const { instance } = await WebAssembly.instantiate(bytes, {})
      return createWasmValidator(instance.exports as unknown as MediasanExports)
    })().catch((error) => {
      // Do not cache a rejected promise: a transient fetch failure must not
      // disable sanitization for the rest of the session.
      validatorPromise = null
      throw error
    })
  }
  return validatorPromise
}

function fourcc(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset]!,
    bytes[offset + 1]!,
    bytes[offset + 2]!,
    bytes[offset + 3]!
  )
}

const MP4_CONTAINER_BOXES = new Set([
  'moov',
  'trak',
  'mdia',
  'minf',
  'stbl',
  'edts',
  'dinf',
  'mvex'
])
const MP4_METADATA_BOXES = new Set(['udta', 'meta', 'uuid', 'XMP_'])

interface Mp4Box {
  type: string
  start: number
  headerSize: number
  size: number
}

function readMp4Boxes(bytes: Uint8Array, start: number, end: number): Mp4Box[] {
  const boxes: Mp4Box[] = []
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let cursor = start
  while (cursor < end) {
    if (end - cursor < 8) throw new MediaSanitizationError('INVALID_VIDEO')
    let size = view.getUint32(cursor, false)
    const type = fourcc(bytes, cursor + 4)
    let headerSize = 8
    if (size === 1) {
      if (end - cursor < 16) throw new MediaSanitizationError('INVALID_VIDEO')
      const high = view.getUint32(cursor + 8, false)
      const low = view.getUint32(cursor + 12, false)
      size = high * 2 ** 32 + low
      headerSize = 16
    } else if (size === 0) {
      size = end - cursor
    }
    if (size < headerSize || cursor + size > end) {
      throw new MediaSanitizationError('INVALID_VIDEO')
    }
    boxes.push({ type, start: cursor, headerSize, size })
    cursor += size
  }
  return boxes
}

function scrubMp4Boxes(bytes: Uint8Array, start: number, end: number): void {
  for (const box of readMp4Boxes(bytes, start, end)) {
    if (MP4_METADATA_BOXES.has(box.type)) {
      bytes.fill(0, box.start + box.headerSize, box.start + box.size)
      bytes[box.start + 4] = 0x66 // 'f'
      bytes[box.start + 5] = 0x72 // 'r'
      bytes[box.start + 6] = 0x65 // 'e'
      bytes[box.start + 7] = 0x65 // 'e'
    } else if (MP4_CONTAINER_BOXES.has(box.type)) {
      scrubMp4Boxes(bytes, box.start + box.headerSize, box.start + box.size)
    }
  }
}

/** Replace MP4 user-data boxes with same-size `free` boxes, keeping offsets valid. */
export function stripMp4Metadata(input: Uint8Array): Uint8Array {
  const out = input.slice()
  scrubMp4Boxes(out, 0, out.length)
  return out
}

/** Remove ICC/EXIF/XMP chunks from WebP and clear the matching VP8X flags. */
export function stripWebpMetadata(input: Uint8Array): Uint8Array {
  if (input.length < 12 || fourcc(input, 0) !== 'RIFF' || fourcc(input, 8) !== 'WEBP') {
    throw new MediaSanitizationError('INVALID_WEBP')
  }
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength)
  const riffEnd = Math.min(input.length, 8 + view.getUint32(4, true))
  const chunks: Uint8Array[] = []
  let cursor = 12
  while (cursor < riffEnd) {
    if (riffEnd - cursor < 8) throw new MediaSanitizationError('INVALID_WEBP')
    const type = fourcc(input, cursor)
    const size = view.getUint32(cursor + 4, true)
    const end = cursor + 8 + size + (size & 1)
    if (end > riffEnd) throw new MediaSanitizationError('INVALID_WEBP')
    const chunk = input.slice(cursor, end)
    if (type !== 'EXIF' && type !== 'XMP ' && type !== 'ICCP') {
      if (type === 'VP8X') {
        if (chunk.length < 9) throw new MediaSanitizationError('INVALID_WEBP')
        // Clear ICC (0x20), EXIF (0x08) and XMP (0x04) flags.
        chunk[8] = chunk[8]! & ~0x2c
      }
      chunks.push(chunk)
    }
    cursor = end
  }
  if (chunks.length === 0) throw new MediaSanitizationError('INVALID_WEBP')
  const bodyLength = 4 + chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const out = new Uint8Array(8 + bodyLength)
  out.set([0x52, 0x49, 0x46, 0x46], 0)
  new DataView(out.buffer).setUint32(4, bodyLength, true)
  out.set([0x57, 0x45, 0x42, 0x50], 8)
  let outCursor = 12
  for (const chunk of chunks) {
    out.set(chunk, outCursor)
    outCursor += chunk.length
  }
  return out
}

export async function sanitizeMp4Video(file: File, validator?: MediaValidator): Promise<File> {
  const name = sanitizeDisplayFilename(file.name)
  const bytes = new Uint8Array(await file.arrayBuffer())
  const stripped = stripMp4Metadata(bytes)
  const active = validator ?? (await loadDefaultValidator())
  const out = active.sanitizeMp4(stripped)
  return new File([out as BlobPart], name, {
    type: file.type || 'video/mp4',
    lastModified: Date.now()
  })
}

export async function sanitizeWebpImage(file: File, validator?: MediaValidator): Promise<File> {
  const name = sanitizeDisplayFilename(file.name)
  const bytes = new Uint8Array(await file.arrayBuffer())
  const stripped = stripWebpMetadata(bytes)
  const active = validator ?? (await loadDefaultValidator())
  active.validateWebp(stripped)
  return new File([stripped as BlobPart], name, {
    type: 'image/webp',
    lastModified: Date.now()
  })
}

const PDF_METADATA_KEYS =
  'Author|Creator|Producer|Title|Subject|Keywords|CreationDate|ModDate|Company|SourceModified|Trapped'

function assertPdfMetadataScrubbable(bytes: Uint8Array): void {
  const raw = new TextDecoder('latin1').decode(bytes)
  if (/\/ObjStm\b/.test(raw) || /\/Encrypt\b/.test(raw)) {
    throw new MediaSanitizationError('UNSUPPORTED_DOCUMENT')
  }
  for (const match of raw.matchAll(
    /<<(?:(?!>>)[\s\S])*?\/Type\s*\/Metadata\b(?:(?!>>)[\s\S])*?>>/g
  )) {
    if (/\/Filter\b/.test(match[0])) {
      throw new MediaSanitizationError('UNSUPPORTED_DOCUMENT')
    }
  }
}

function scrubPdfLiteralMetadata(text: string): string {
  const pattern = new RegExp(`\\/(?:${PDF_METADATA_KEYS})\\s*\\(`, 'g')
  let out = text
  let match: RegExpExecArray | null
  while ((match = pattern.exec(out))) {
    const open = match.index + match[0].length - 1
    let cursor = open + 1
    let depth = 1
    while (cursor < out.length && depth > 0) {
      const ch = out[cursor]
      if (ch === '\\') {
        cursor += 2
        continue
      }
      if (ch === '(') depth += 1
      else if (ch === ')') depth -= 1
      cursor += 1
    }
    if (depth !== 0) throw new MediaSanitizationError('INVALID_DOCUMENT')
    const close = cursor - 1
    out = out.slice(0, open + 1) + ' '.repeat(Math.max(0, close - open - 1)) + out.slice(close)
    pattern.lastIndex = close + 1
  }
  return out
}

function scrubPdfMetadataStreams(text: string): string {
  const dictPattern = /<<(?:(?!>>)[\s\S])*?\/Type\s*\/Metadata\b(?:(?!>>)[\s\S])*?>>/g
  let out = text
  let match: RegExpExecArray | null
  while ((match = dictPattern.exec(out))) {
    const afterDict = match.index + match[0].length
    const streamMatch = /^\s*stream(\r\n|\n|\r)/.exec(out.slice(afterDict))
    if (!streamMatch) continue
    const dataStart = afterDict + streamMatch[0].length
    const end = out.indexOf('endstream', dataStart)
    if (end < 0) throw new MediaSanitizationError('INVALID_DOCUMENT')
    out = out.slice(0, dataStart) + ' '.repeat(end - dataStart) + out.slice(end)
    dictPattern.lastIndex = end + 'endstream'.length
  }
  return out
}

function scrubPdfMetadata(bytes: Uint8Array): Uint8Array {
  let text = new TextDecoder('latin1').decode(bytes)
  const replaceSameLength = (match: string) => ' '.repeat(match.length)
  text = scrubPdfMetadataStreams(text)
  text = scrubPdfLiteralMetadata(text)
  text = text.replace(
    new RegExp(`(\\/(?:${PDF_METADATA_KEYS})\\s*)<[0-9A-Fa-f\\s]+>`, 'g'),
    (match, key: string) => {
      const inner = match.length - key.length - 2
      return `${key}<${'0'.repeat(Math.max(0, inner))}>`
    }
  )
  text = text.replace(/<x:xmpmeta[\s\S]*?<\/x:xmpmeta>/g, replaceSameLength)
  text = text.replace(/<rdf:RDF[\s\S]*?<\/rdf:RDF>/g, replaceSameLength)
  text = text.replace(/\/Metadata\s+\d+\s+\d+\s+R/g, replaceSameLength)
  const out = new Uint8Array(bytes.length)
  for (let i = 0; i < text.length && i < out.length; i++) out[i] = text.charCodeAt(i) & 0xff
  return out
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i]!
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  return (crc ^ 0xffffffff) >>> 0
}

const NEUTRAL_CORE_XML =
  '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"/>'
const NEUTRAL_APP_XML =
  '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"/>'
const NEUTRAL_CUSTOM_XML =
  '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties"/>'
const NEUTRAL_ODF_META =
  '<office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"/>'
const NEUTRAL_RDF = '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/>'

function metadataReplacement(name: string): Uint8Array | null {
  const lower = name.toLowerCase()
  if (lower === 'docprops/core.xml') return new TextEncoder().encode(NEUTRAL_CORE_XML)
  if (lower === 'docprops/app.xml') return new TextEncoder().encode(NEUTRAL_APP_XML)
  if (lower === 'docprops/custom.xml') return new TextEncoder().encode(NEUTRAL_CUSTOM_XML)
  if (lower === 'meta.xml') return new TextEncoder().encode(NEUTRAL_ODF_META)
  if (lower === 'manifest.rdf') return new TextEncoder().encode(NEUTRAL_RDF)
  if (lower.startsWith('docprops/') || lower.startsWith('thumbnails/')) return new Uint8Array(0)
  return null
}

interface ZipEntry {
  name: string
  central: Uint8Array
  payload: Uint8Array
  nameBytes: Uint8Array
  extraLocal: Uint8Array
  flags: number
  method: number
  crc: number
  compSize: number
  uncompSize: number
}

function readZipU64(view: DataView, offset: number): number {
  if (offset + 8 > view.byteLength) throw new MediaSanitizationError('INVALID_DOCUMENT')
  const value = view.getBigUint64(offset, true)
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new MediaSanitizationError('UNSUPPORTED_DOCUMENT')
  }
  return Number(value)
}

function readZip64CentralExtra(
  view: DataView,
  extraStart: number,
  extraLen: number,
  values: {
    compSentinel: boolean
    uncompSentinel: boolean
    offsetSentinel: boolean
    compSize: number
    uncompSize: number
    localOffset: number
  }
): { compSize: number; uncompSize: number; localOffset: number } {
  const end = extraStart + extraLen
  let cursor = extraStart
  while (cursor + 4 <= end) {
    const headerId = view.getUint16(cursor, true)
    const size = view.getUint16(cursor + 2, true)
    cursor += 4
    if (cursor + size > end) throw new MediaSanitizationError('INVALID_DOCUMENT')
    if (headerId === 0x0001) {
      let field = cursor
      const fieldEnd = cursor + size
      const next = (): number => {
        if (field + 8 > fieldEnd) throw new MediaSanitizationError('INVALID_DOCUMENT')
        const value = readZipU64(view, field)
        field += 8
        return value
      }
      if (values.uncompSentinel) values.uncompSize = next()
      if (values.compSentinel) values.compSize = next()
      if (values.offsetSentinel) values.localOffset = next()
      return values
    }
    cursor += size
  }
  throw new MediaSanitizationError('INVALID_DOCUMENT')
}

export function sanitizeZipDocument(bytes: Uint8Array): Uint8Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let eocd = -1
  const minEocd = Math.max(0, bytes.length - 65557)
  for (let i = bytes.length - 22; i >= minEocd; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new MediaSanitizationError('INVALID_DOCUMENT')
  let entryCount = view.getUint16(eocd + 10, true)
  let cdSize = view.getUint32(eocd + 12, true)
  let cdOffset = view.getUint32(eocd + 16, true)
  const commentLength = view.getUint16(eocd + 20, true)
  if (eocd + 22 + commentLength > bytes.length) {
    throw new MediaSanitizationError('INVALID_DOCUMENT')
  }
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    if (eocd < 20 || view.getUint32(eocd - 20, true) !== 0x07064b50) {
      throw new MediaSanitizationError('INVALID_DOCUMENT')
    }
    const zip64Offset = readZipU64(view, eocd - 12)
    if (zip64Offset + 56 > eocd || view.getUint32(zip64Offset, true) !== 0x06064b50) {
      throw new MediaSanitizationError('INVALID_DOCUMENT')
    }
    entryCount = readZipU64(view, zip64Offset + 32)
    cdSize = readZipU64(view, zip64Offset + 40)
    cdOffset = readZipU64(view, zip64Offset + 48)
  }
  if (entryCount > 0xffff || cdOffset > eocd || cdSize > eocd - cdOffset) {
    throw new MediaSanitizationError('UNSUPPORTED_DOCUMENT')
  }
  const entries: ZipEntry[] = []
  let cursor = cdOffset
  for (let index = 0; index < entryCount; index++) {
    if (cursor + 46 > eocd || view.getUint32(cursor, true) !== 0x02014b50) {
      throw new MediaSanitizationError('INVALID_DOCUMENT')
    }
    const flags = view.getUint16(cursor + 8, true)
    const method = view.getUint16(cursor + 10, true)
    if ((flags & 0x0001) !== 0 || (flags & 0x0040) !== 0 || method === 99) {
      throw new MediaSanitizationError('UNSUPPORTED_DOCUMENT')
    }
    const crc = view.getUint32(cursor + 16, true)
    const compSizeRaw = view.getUint32(cursor + 20, true)
    const uncompSizeRaw = view.getUint32(cursor + 24, true)
    const nameLen = view.getUint16(cursor + 28, true)
    const extraLen = view.getUint16(cursor + 30, true)
    const entryCommentLen = view.getUint16(cursor + 32, true)
    const localOffsetRaw = view.getUint32(cursor + 42, true)
    if (nameLen === 0) throw new MediaSanitizationError('INVALID_DOCUMENT')
    const total = 46 + nameLen + extraLen + entryCommentLen
    if (cursor + total > eocd) throw new MediaSanitizationError('INVALID_DOCUMENT')
    let compSize = compSizeRaw
    let uncompSize = uncompSizeRaw
    let localOffset = localOffsetRaw
    if (
      compSizeRaw === 0xffffffff ||
      uncompSizeRaw === 0xffffffff ||
      localOffsetRaw === 0xffffffff
    ) {
      const parsed = readZip64CentralExtra(view, cursor + 46 + nameLen, extraLen, {
        compSentinel: compSizeRaw === 0xffffffff,
        uncompSentinel: uncompSizeRaw === 0xffffffff,
        offsetSentinel: localOffsetRaw === 0xffffffff,
        compSize,
        uncompSize,
        localOffset
      })
      compSize = parsed.compSize
      uncompSize = parsed.uncompSize
      localOffset = parsed.localOffset
    }
    const central = bytes.slice(cursor, cursor + 46 + nameLen + extraLen)
    const nameBytes = bytes.slice(cursor + 46, cursor + 46 + nameLen)
    const name = new TextDecoder().decode(nameBytes)
    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) {
      throw new MediaSanitizationError('INVALID_DOCUMENT')
    }
    const localNameLen = view.getUint16(localOffset + 26, true)
    const localExtraLen = view.getUint16(localOffset + 28, true)
    if (
      localNameLen !== nameLen ||
      localOffset + 30 + localNameLen > bytes.length ||
      bytes
        .slice(localOffset + 30, localOffset + 30 + localNameLen)
        .some((byte, index) => byte !== nameBytes[index])
    ) {
      throw new MediaSanitizationError('INVALID_DOCUMENT')
    }
    const payloadStart = localOffset + 30 + localNameLen + localExtraLen
    if (payloadStart + compSize > bytes.length) {
      throw new MediaSanitizationError('INVALID_DOCUMENT')
    }
    const payload = bytes.slice(payloadStart, payloadStart + compSize)
    const extraLocal = bytes.slice(localOffset + 30 + localNameLen, payloadStart)
    entries.push({
      name,
      central,
      payload,
      nameBytes,
      extraLocal,
      flags,
      method,
      crc,
      compSize,
      uncompSize
    })
    cursor += total
  }

  const parts: Uint8Array[] = []
  const centralParts: Uint8Array[] = []
  let offset = 0
  for (const entry of entries) {
    const replacement = metadataReplacement(entry.name)
    let payload = entry.payload
    let method = entry.method
    let crc = entry.crc
    let compSize = entry.compSize
    let uncompSize = entry.uncompSize
    let flags = entry.flags
    if (replacement) {
      payload = replacement
      method = 0
      crc = crc32(payload)
      compSize = payload.length
      uncompSize = payload.length
    }
    flags = flags & ~0x08
    const localExtra = entry.extraLocal
    const local = new Uint8Array(30 + entry.nameBytes.length + localExtra.length + payload.length)
    const localView = new DataView(local.buffer)
    localView.setUint32(0, 0x04034b50, true)
    localView.setUint16(4, 20, true)
    localView.setUint16(6, flags, true)
    localView.setUint16(8, method, true)
    localView.setUint16(10, 0, true)
    localView.setUint16(12, 0, true)
    localView.setUint32(14, crc, true)
    localView.setUint32(18, compSize, true)
    localView.setUint32(22, uncompSize, true)
    localView.setUint16(26, entry.nameBytes.length, true)
    localView.setUint16(28, localExtra.length, true)
    local.set(entry.nameBytes, 30)
    local.set(localExtra, 30 + entry.nameBytes.length)
    local.set(payload, 30 + entry.nameBytes.length + localExtra.length)
    parts.push(local)

    const central = entry.central.slice()
    const centralView = new DataView(central.buffer)
    centralView.setUint16(8, flags, true)
    centralView.setUint16(10, method, true)
    centralView.setUint32(16, crc, true)
    centralView.setUint32(20, compSize, true)
    centralView.setUint32(24, uncompSize, true)
    centralView.setUint32(42, offset, true)
    centralParts.push(central)
    offset += local.length
  }

  const centralOffset = offset
  let centralSize = 0
  for (const part of centralParts) {
    parts.push(part)
    centralSize += part.length
  }
  const eocdOut = new Uint8Array(22)
  const eocdView = new DataView(eocdOut.buffer)
  eocdView.setUint32(0, 0x06054b50, true)
  eocdView.setUint16(8, entries.length, true)
  eocdView.setUint16(10, entries.length, true)
  eocdView.setUint32(12, centralSize, true)
  eocdView.setUint32(16, centralOffset, true)
  eocdView.setUint16(20, 0, true)
  parts.push(eocdOut)

  const out = new Uint8Array(offset + centralSize + eocdOut.length)
  let outOffset = 0
  for (const part of parts) {
    out.set(part, outOffset)
    outOffset += part.length
  }
  return out
}

const ZIP_DOCUMENT_EXTENSIONS = new Set(['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp'])

export function isZipDocument(file: File): boolean {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
  if (ZIP_DOCUMENT_EXTENSIONS.has(ext)) return true
  const type = file.type.toLowerCase()
  return (
    type.includes('officedocument') || type.includes('opendocument') || type === 'application/zip'
  )
}

export function isPdfDocument(file: File): boolean {
  return file.type.toLowerCase() === 'application/pdf' || /\.pdf$/i.test(file.name)
}

// Hand-written parser: fails closed on anything it cannot fully scrub (unreviewed).
export function sanitizePdfDocument(bytes: Uint8Array): Uint8Array {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024))
  const tail = new TextDecoder('latin1').decode(bytes.subarray(Math.max(0, bytes.length - 2048)))
  if (!head.includes('%PDF-') || !tail.includes('%%EOF')) {
    throw new MediaSanitizationError('INVALID_DOCUMENT')
  }
  assertPdfMetadataScrubbable(bytes)
  return scrubPdfMetadata(bytes)
}

export async function sanitizeDocument(file: File): Promise<File> {
  const name = sanitizeDisplayFilename(file.name)
  const bytes = new Uint8Array(await file.arrayBuffer())
  let out: Uint8Array
  let type = file.type
  if (isPdfDocument(file)) {
    out = sanitizePdfDocument(bytes)
    type = 'application/pdf'
  } else if (isZipDocument(file)) {
    out = sanitizeZipDocument(bytes)
  } else {
    throw new MediaSanitizationError('UNSUPPORTED_DOCUMENT')
  }
  return new File([out as BlobPart], name, { type, lastModified: Date.now() })
}
