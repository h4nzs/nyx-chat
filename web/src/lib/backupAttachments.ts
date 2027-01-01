// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { sha256 } from 'hash-wasm'
import {
  BackupFormatError,
  BACKUP_NONCE_BYTES,
  BACKUP_TAG_BYTES,
  type BackupCryptoBackend
} from './backupFormat'

export const BACKUP_ATTACHMENT_CHUNK_BYTES = 4 * 1024 * 1024
export const BACKUP_ATTACHMENT_MAX_BYTES = 500 * 1024 * 1024
export const BACKUP_ATTACHMENT_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/
export const BACKUP_ATTACHMENT_SHA256_PATTERN = /^[0-9a-f]{64}$/

const ATTACHMENT_KEY_CONTEXT = 'nyx-backup-attachment-key-v1'
const ATTACHMENT_NONCE_CONTEXT = 'nyx-backup-attachment-nonce-v1'
const ATTACHMENT_AAD_PREFIX = 'nyxb:v1:attachment:'
const MEDIA_KEY_PLAINTEXT_BYTES = 43
const SEALED_MEDIA_KEY_BYTES = MEDIA_KEY_PLAINTEXT_BYTES + BACKUP_TAG_BYTES
const MAX_ATTACHMENT_PARTS = Math.ceil(BACKUP_ATTACHMENT_MAX_BYTES / BACKUP_ATTACHMENT_CHUNK_BYTES)

export interface BackupMediaKeyRecord {
  id: string
  nonce: Uint8Array
  sealedKey: Uint8Array
  size: number
  parts: number
  sha256: string
}

export interface BackupAttachmentChunkRecord {
  id: string
  attachmentId: string
  part: number
  data: Uint8Array
}

export interface ValidatedBackupAttachment {
  id: string
  meta: BackupMediaKeyRecord
  chunks: Uint8Array[]
}

export interface ValidatedBackupAttachments {
  entries: ValidatedBackupAttachment[]
}

export interface BackupAttachmentStorage {
  list(): Promise<Array<{ id: string; data: Uint8Array }>>
  write(id: string, data: Uint8Array): Promise<void>
  clear?(): Promise<void>
  replaceAll?(entries: Array<{ id: string; data: Uint8Array }>): Promise<void>
}

export interface BackupAttachmentSodium {
  crypto_secretstream_xchacha20poly1305_HEADERBYTES: number
  crypto_secretstream_xchacha20poly1305_ABYTES: number
  crypto_secretstream_xchacha20poly1305_TAG_FINAL: number
  crypto_secretstream_xchacha20poly1305_init_pull(header: Uint8Array, key: Uint8Array): unknown
  free(state: unknown): void
  crypto_secretstream_xchacha20poly1305_pull(
    state: unknown,
    chunk: Uint8Array,
    ad: Uint8Array | null
  ): { message: Uint8Array; tag: number } | false
  from_base64(data: string, variant?: number): Uint8Array
  base64_variants: { URLSAFE_NO_PADDING: number }
}

function utf8Encode(text: string): Uint8Array {
  const raw = new TextEncoder().encode(text)
  return raw.constructor === Uint8Array ? raw : new Uint8Array(raw)
}

function utf8Decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes)
}

function hexToBytes(hex: string): Uint8Array {
  if (!/^[0-9a-f]+$/.test(hex) || hex.length % 2 !== 0) {
    throw new BackupFormatError('Invalid attachment digest')
  }
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let length = 0
  for (const part of parts) length += part.length
  const out = new Uint8Array(length)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

export async function deriveBackupAttachmentKey(backupKey: Uint8Array): Promise<Uint8Array> {
  if (backupKey.length !== 32) throw new BackupFormatError('Wrong backup key length')
  const digest = await sha256(
    concatBytes([utf8Encode(ATTACHMENT_KEY_CONTEXT), protocolNul(), backupKey])
  )
  return hexToBytes(digest)
}

function protocolNul(): Uint8Array {
  return new Uint8Array([0])
}

async function attachmentNonce(key: Uint8Array, id: string): Promise<Uint8Array> {
  const digest = await sha256(
    concatBytes([key, utf8Encode(ATTACHMENT_NONCE_CONTEXT), protocolNul(), utf8Encode(id)])
  )
  return hexToBytes(digest).slice(0, BACKUP_NONCE_BYTES)
}

function attachmentAad(id: string): Uint8Array {
  return utf8Encode(`${ATTACHMENT_AAD_PREFIX}${id}`)
}

export async function attachmentSha256(data: Uint8Array): Promise<string> {
  return sha256(data)
}

export async function buildBackupAttachmentRecords(opts: {
  attachments: Array<{ id: string; data: Uint8Array }>
  key: Uint8Array
  crypto: BackupCryptoBackend
}): Promise<{
  mediaKeys: BackupMediaKeyRecord[]
  attachments: BackupAttachmentChunkRecord[]
}> {
  const attachmentKey = await deriveBackupAttachmentKey(opts.key)
  const sorted = opts.attachments.slice().sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const seen = new Set<string>()
  const mediaKeys: BackupMediaKeyRecord[] = []
  const attachments: BackupAttachmentChunkRecord[] = []

  for (const attachment of sorted) {
    const { id, data } = attachment
    if (!(data instanceof Uint8Array) || data.length === 0) {
      throw new BackupFormatError('Attachment data is empty or not binary')
    }
    if (!BACKUP_ATTACHMENT_ID_PATTERN.test(id)) {
      throw new BackupFormatError('Invalid attachment media key id')
    }
    if (seen.has(id)) throw new BackupFormatError('Duplicate attachment media key')
    seen.add(id)
    if (data.length > BACKUP_ATTACHMENT_MAX_BYTES) {
      throw new BackupFormatError(
        `Attachment exceeds the backup limit of ${BACKUP_ATTACHMENT_MAX_BYTES} bytes`
      )
    }

    const parts = Math.ceil(data.length / BACKUP_ATTACHMENT_CHUNK_BYTES)
    const nonce = await attachmentNonce(attachmentKey, id)
    const sealedKey = opts.crypto.aeadSeal({
      key: attachmentKey,
      nonce,
      plaintext: utf8Encode(id),
      aad: attachmentAad(id)
    })
    if (sealedKey.length !== SEALED_MEDIA_KEY_BYTES) {
      throw new BackupFormatError('Attachment media key seal has an unexpected length')
    }

    mediaKeys.push({
      id,
      nonce,
      sealedKey,
      size: data.length,
      parts,
      sha256: await attachmentSha256(data)
    })

    for (let part = 0; part < parts; part++) {
      attachments.push({
        id: `${id}:${part}`,
        attachmentId: id,
        part,
        data: data.slice(
          part * BACKUP_ATTACHMENT_CHUNK_BYTES,
          Math.min(data.length, (part + 1) * BACKUP_ATTACHMENT_CHUNK_BYTES)
        )
      })
    }
  }

  return { mediaKeys, attachments }
}

function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BackupFormatError(`${context} is not an object`)
  }
  return value as Record<string, unknown>
}

function assertExactKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  context: string
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key))
      throw new BackupFormatError(`${context} has an unknown field: ${key}`)
  }
  for (const key of allowed) {
    if (!(key in record)) throw new BackupFormatError(`${context} is missing field: ${key}`)
  }
}

function readMediaKeyRecord(value: unknown, index: number): BackupMediaKeyRecord {
  const context = `mediaKeys[${index}]`
  const record = asRecord(value, context)
  assertExactKeys(record, ['id', 'nonce', 'sealedKey', 'size', 'parts', 'sha256'], context)
  const { id, nonce, sealedKey, size, parts, sha256: digest } = record
  if (typeof id !== 'string' || !BACKUP_ATTACHMENT_ID_PATTERN.test(id)) {
    throw new BackupFormatError(`${context} has an invalid media key id`)
  }
  if (!(nonce instanceof Uint8Array) || nonce.length !== BACKUP_NONCE_BYTES) {
    throw new BackupFormatError(`${context} has an invalid nonce`)
  }
  if (!(sealedKey instanceof Uint8Array) || sealedKey.length !== SEALED_MEDIA_KEY_BYTES) {
    throw new BackupFormatError(`${context} has an invalid sealed media key`)
  }
  if (
    typeof size !== 'number' ||
    !Number.isInteger(size) ||
    size <= 0 ||
    size > BACKUP_ATTACHMENT_MAX_BYTES
  ) {
    throw new BackupFormatError(`${context} has an invalid size`)
  }
  const expectedParts = Math.ceil(size / BACKUP_ATTACHMENT_CHUNK_BYTES)
  if (
    typeof parts !== 'number' ||
    !Number.isInteger(parts) ||
    parts < 1 ||
    parts > MAX_ATTACHMENT_PARTS ||
    parts !== expectedParts
  ) {
    throw new BackupFormatError(`${context} has an invalid part count`)
  }
  if (typeof digest !== 'string' || !BACKUP_ATTACHMENT_SHA256_PATTERN.test(digest)) {
    throw new BackupFormatError(`${context} has an invalid sha256`)
  }
  return {
    id,
    nonce: nonce.slice(),
    sealedKey: sealedKey.slice(),
    size,
    parts,
    sha256: digest
  }
}

function readChunkRecord(value: unknown, index: number): BackupAttachmentChunkRecord {
  const context = `attachments[${index}]`
  const record = asRecord(value, context)
  assertExactKeys(record, ['id', 'attachmentId', 'part', 'data'], context)
  const { id, attachmentId, part, data } = record
  if (typeof id !== 'string' || id.length > 128) {
    throw new BackupFormatError(`${context} has an invalid id`)
  }
  if (typeof attachmentId !== 'string' || !BACKUP_ATTACHMENT_ID_PATTERN.test(attachmentId)) {
    throw new BackupFormatError(`${context} has an invalid attachmentId`)
  }
  if (
    typeof part !== 'number' ||
    !Number.isInteger(part) ||
    part < 0 ||
    part > MAX_ATTACHMENT_PARTS
  ) {
    throw new BackupFormatError(`${context} has an invalid part`)
  }
  if (id !== `${attachmentId}:${part}`) {
    throw new BackupFormatError(`${context} id does not match attachmentId and part`)
  }
  if (
    !(data instanceof Uint8Array) ||
    data.length === 0 ||
    data.length > BACKUP_ATTACHMENT_CHUNK_BYTES
  ) {
    throw new BackupFormatError(`${context} has invalid chunk data`)
  }
  return {
    id,
    attachmentId,
    part,
    data: data.slice()
  }
}

export function validateBackupAttachmentTables(
  recordsByTable: Record<string, unknown[]>
): ValidatedBackupAttachments | null {
  const hasMediaKeys = Object.prototype.hasOwnProperty.call(recordsByTable, 'mediaKeys')
  const hasAttachments = Object.prototype.hasOwnProperty.call(recordsByTable, 'attachments')
  if (!hasMediaKeys && !hasAttachments) return null
  if (!hasMediaKeys || !hasAttachments) {
    throw new BackupFormatError('Backup attachments are incomplete: mediaKeys/attachments missing')
  }
  const mediaKeyRows = recordsByTable.mediaKeys
  const attachmentRows = recordsByTable.attachments
  if (!Array.isArray(mediaKeyRows) || !Array.isArray(attachmentRows)) {
    throw new BackupFormatError('Backup attachment tables are not arrays')
  }

  const metaById = new Map<string, BackupMediaKeyRecord>()
  for (let i = 0; i < mediaKeyRows.length; i++) {
    const meta = readMediaKeyRecord(mediaKeyRows[i], i)
    if (metaById.has(meta.id)) throw new BackupFormatError('Duplicate attachment media key')
    metaById.set(meta.id, meta)
  }

  const chunksById = new Map<string, Map<number, Uint8Array>>()
  for (let i = 0; i < attachmentRows.length; i++) {
    const chunk = readChunkRecord(attachmentRows[i], i)
    const meta = metaById.get(chunk.attachmentId)
    if (!meta) throw new BackupFormatError('Attachment chunk points at an unknown media key')
    if (chunk.part >= meta.parts) {
      throw new BackupFormatError('Attachment chunk part exceeds the declared part count')
    }
    let parts = chunksById.get(chunk.attachmentId)
    if (!parts) {
      parts = new Map()
      chunksById.set(chunk.attachmentId, parts)
    }
    if (parts.has(chunk.part)) {
      throw new BackupFormatError('Duplicate attachment chunk part')
    }
    parts.set(chunk.part, chunk.data)
  }

  const entries: ValidatedBackupAttachment[] = []
  const sortedIds = [...metaById.keys()].sort()
  for (const id of sortedIds) {
    const meta = metaById.get(id)!
    const parts = chunksById.get(id)
    if (!parts || parts.size !== meta.parts) {
      throw new BackupFormatError('Attachment is missing one or more chunks')
    }
    let total = 0
    const chunks: Uint8Array[] = []
    for (let part = 0; part < meta.parts; part++) {
      const data = parts.get(part)
      if (!data) throw new BackupFormatError('Attachment is missing a chunk')
      const expectedLength =
        part === meta.parts - 1
          ? meta.size - part * BACKUP_ATTACHMENT_CHUNK_BYTES
          : BACKUP_ATTACHMENT_CHUNK_BYTES
      if (data.length !== expectedLength) {
        throw new BackupFormatError('Attachment chunk has an invalid length')
      }
      total += data.length
      chunks.push(data)
    }
    if (total !== meta.size)
      throw new BackupFormatError('Attachment size does not match its chunks')
    entries.push({ id, meta, chunks })
  }

  return { entries }
}

function decodeMediaKey(id: string, sodium: BackupAttachmentSodium): Uint8Array {
  let key: Uint8Array
  try {
    key = sodium.from_base64(id, sodium.base64_variants.URLSAFE_NO_PADDING)
  } catch {
    throw new BackupFormatError('Invalid attachment media key encoding')
  }
  if (key.length !== 32) throw new BackupFormatError('Attachment media key has the wrong length')
  return key
}

export function verifyAttachmentBlob(
  ciphertext: Uint8Array,
  mediaKeyB64: string,
  sodium: BackupAttachmentSodium
): void {
  const key = decodeMediaKey(mediaKeyB64, sodium)
  const headerSize = sodium.crypto_secretstream_xchacha20poly1305_HEADERBYTES
  const abytes = sodium.crypto_secretstream_xchacha20poly1305_ABYTES
  if (ciphertext.length <= headerSize) {
    throw new BackupFormatError('Attachment blob is too short')
  }
  const header = ciphertext.slice(0, headerSize)
  const state = sodium.crypto_secretstream_xchacha20poly1305_init_pull(header, key)
  try {
    const chunkSize = 1024 * 1024 + abytes
    let offset = headerSize
    let lastTag: number | null = null
    while (offset < ciphertext.length) {
      const chunk = ciphertext.slice(offset, Math.min(ciphertext.length, offset + chunkSize))
      const pulled = sodium.crypto_secretstream_xchacha20poly1305_pull(state, chunk, null)
      if (!pulled) throw new BackupFormatError('Attachment blob failed authentication')
      lastTag = pulled.tag
      offset += chunk.length
    }
    if (lastTag !== sodium.crypto_secretstream_xchacha20poly1305_TAG_FINAL) {
      throw new BackupFormatError('Attachment blob is truncated')
    }
  } finally {
    sodium.free(state)
  }
}

export async function verifyBackupAttachmentTables(opts: {
  recordsByTable: Record<string, unknown[]>
  key: Uint8Array
  crypto: BackupCryptoBackend
  sodium: BackupAttachmentSodium
}): Promise<ValidatedBackupAttachments | null> {
  const validated = validateBackupAttachmentTables(opts.recordsByTable)
  if (!validated || validated.entries.length === 0) return validated

  const attachmentKey = await deriveBackupAttachmentKey(opts.key)
  for (const entry of validated.entries) {
    const opened = opts.crypto.aeadOpen({
      key: attachmentKey,
      nonce: entry.meta.nonce,
      ciphertext: entry.meta.sealedKey,
      aad: attachmentAad(entry.id)
    })
    if (!opened) throw new BackupFormatError('Attachment media key failed authentication')
    if (utf8Decode(opened) !== entry.id) {
      throw new BackupFormatError('Attachment media key does not match its id')
    }
    decodeMediaKey(entry.id, opts.sodium)
  }

  const sample = validated.entries[0]!
  const sampleData = concatBytes(sample.chunks)
  if ((await attachmentSha256(sampleData)) !== sample.meta.sha256) {
    throw new BackupFormatError('Attachment sample checksum mismatch')
  }
  verifyAttachmentBlob(sampleData, sample.id, opts.sodium)
  return validated
}

export async function writeBackupAttachments(
  validated: ValidatedBackupAttachments,
  storage: BackupAttachmentStorage
): Promise<{ count: number; sampleId: string | null }> {
  if (validated.entries.length === 0) {
    if (storage.replaceAll) await storage.replaceAll([])
    else if (storage.clear) await storage.clear()
    return { count: 0, sampleId: null }
  }
  if (storage.replaceAll) {
    await storage.replaceAll(
      validated.entries.map((entry) => ({ id: entry.id, data: concatBytes(entry.chunks) }))
    )
    return { count: validated.entries.length, sampleId: validated.entries[0]!.id }
  }
  if (storage.clear) await storage.clear()
  for (const entry of validated.entries) {
    await storage.write(entry.id, concatBytes(entry.chunks))
  }
  return { count: validated.entries.length, sampleId: validated.entries[0]!.id }
}

export async function restoreBackupAttachmentTables(opts: {
  recordsByTable: Record<string, unknown[]>
  key: Uint8Array
  crypto: BackupCryptoBackend
  storage: BackupAttachmentStorage
  sodium: BackupAttachmentSodium
}): Promise<{ count: number; sampleId: string | null }> {
  const validated = await verifyBackupAttachmentTables(opts)
  if (!validated) return { count: 0, sampleId: null }
  return writeBackupAttachments(validated, opts.storage)
}

export async function readBackupAttachmentTables(opts: {
  storage: BackupAttachmentStorage
  key: Uint8Array
  crypto: BackupCryptoBackend
}): Promise<{ mediaKeys: BackupMediaKeyRecord[]; attachments: BackupAttachmentChunkRecord[] }> {
  const files = await opts.storage.list()
  const attachments = files
    .filter((file) => BACKUP_ATTACHMENT_ID_PATTERN.test(file.id))
    .map((file) => ({ id: file.id, data: file.data }))
  return buildBackupAttachmentRecords({ attachments, key: opts.key, crypto: opts.crypto })
}

export function createMemoryAttachmentStorage(
  initial: Record<string, Uint8Array> = {}
): BackupAttachmentStorage & { data: Map<string, Uint8Array> } {
  const data = new Map<string, Uint8Array>()
  for (const [id, bytes] of Object.entries(initial)) data.set(id, bytes.slice())
  return {
    data,
    async list() {
      return [...data.entries()].map(([id, bytes]) => ({ id, data: bytes.slice() }))
    },
    async write(id, bytes) {
      data.set(id, bytes.slice())
    },
    async clear() {
      data.clear()
    },
    async replaceAll(entries) {
      const next = new Map<string, Uint8Array>()
      for (const entry of entries) next.set(entry.id, entry.data.slice())
      data.clear()
      for (const [id, bytes] of next) data.set(id, bytes)
    }
  }
}
