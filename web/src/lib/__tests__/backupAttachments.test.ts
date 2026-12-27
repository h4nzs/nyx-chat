// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeAll, describe, expect, it } from 'vitest'
import sodium from 'libsodium-wrappers'

import {
  BACKUP_HEADER_BYTES,
  BACKUP_SALT_BYTES,
  BackupFormatError,
  BackupFrameType,
  buildBackupArchive,
  libsodiumBackupCrypto,
  parseBackupArchive
} from '../backupFormat'
import {
  BACKUP_TABLE_FRAME_TYPE,
  buildBackupFrames,
  chunksToRecordsByTable,
  libsodiumBackupValueCodec,
  readBackupChunks,
  type BackupValueCodec
} from '../backupPayload'
import { restoreFramedBackup } from '../backupRestore'
import {
  BACKUP_ATTACHMENT_CHUNK_BYTES,
  BACKUP_ATTACHMENT_MAX_BYTES,
  buildBackupAttachmentRecords,
  createMemoryAttachmentStorage,
  deriveBackupAttachmentKey,
  readBackupAttachmentTables,
  restoreBackupAttachmentTables,
  verifyAttachmentBlob,
  type BackupAttachmentSodium
} from '../backupAttachments'

let cryptoBackend: ReturnType<typeof libsodiumBackupCrypto>
let codec: BackupValueCodec
let sodiumLike: BackupAttachmentSodium

beforeAll(async () => {
  await sodium.ready
  cryptoBackend = libsodiumBackupCrypto(
    sodium as unknown as Parameters<typeof libsodiumBackupCrypto>[0]
  )
  codec = libsodiumBackupValueCodec(
    sodium as unknown as Parameters<typeof libsodiumBackupValueCodec>[0]
  )
  sodiumLike = sodium as unknown as BackupAttachmentSodium
})

const concat = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function encryptAttachment(plaintext: Uint8Array): { id: string; data: Uint8Array } {
  const s = sodium as unknown as {
    randombytes_buf(length: number): Uint8Array
    to_base64(data: Uint8Array, variant?: number): string
    base64_variants: { URLSAFE_NO_PADDING: number }
    crypto_secretstream_xchacha20poly1305_init_push(key: Uint8Array): {
      state: unknown
      header: Uint8Array
    }
    crypto_secretstream_xchacha20poly1305_push(
      state: unknown,
      message: Uint8Array,
      ad: Uint8Array | null,
      tag: number
    ): Uint8Array
    crypto_secretstream_xchacha20poly1305_TAG_FINAL: number
    free(state: unknown): void
  }
  const key = s.randombytes_buf(32)
  const id = s.to_base64(key, s.base64_variants.URLSAFE_NO_PADDING)
  const { state, header } = s.crypto_secretstream_xchacha20poly1305_init_push(key)
  const chunkSize = 1024 * 1024
  const pieces: Uint8Array[] = [header]
  try {
    for (let offset = 0; offset < plaintext.length; offset += chunkSize) {
      const last = offset + chunkSize >= plaintext.length
      pieces.push(
        s.crypto_secretstream_xchacha20poly1305_push(
          state,
          plaintext.slice(offset, offset + chunkSize),
          null,
          last ? s.crypto_secretstream_xchacha20poly1305_TAG_FINAL : 0
        )
      )
    }
  } finally {
    s.free(state)
  }
  return { id, data: concat(pieces) }
}

function plaintext(length: number, seed = 7): Uint8Array {
  const out = new Uint8Array(length)
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed) & 0xff
  return out
}

describe('backupAttachments: derived key & roundtrip', () => {
  it('derives a domain-separated 32-byte key from the backup key', async () => {
    const backupKey = plaintext(32, 1)
    const derived = await deriveBackupAttachmentKey(backupKey)
    expect(derived).toHaveLength(32)
    expect(Array.from(derived)).not.toEqual(Array.from(backupKey))
    expect(Array.from(await deriveBackupAttachmentKey(backupKey))).toEqual(Array.from(derived))
    expect(Array.from(await deriveBackupAttachmentKey(plaintext(32, 2)))).not.toEqual(
      Array.from(derived)
    )
    await expect(deriveBackupAttachmentKey(new Uint8Array(31))).rejects.toThrow(BackupFormatError)
  })

  it('chunks large blobs, archives within size bounds, restores and verifies a sample blob', async () => {
    const backupKey = sodium.randombytes_buf(32)
    const small = encryptAttachment(plaintext(2048, 3))
    const largePlain = plaintext(BACKUP_ATTACHMENT_CHUNK_BYTES + 123, 5)
    const large = encryptAttachment(largePlain)
    expect(large.data.length).toBeGreaterThan(BACKUP_ATTACHMENT_CHUNK_BYTES)

    const built = await buildBackupAttachmentRecords({
      attachments: [small, large],
      key: backupKey,
      crypto: cryptoBackend
    })
    expect(built.mediaKeys).toHaveLength(2)
    expect(built.attachments).toHaveLength(3)
    expect(built.mediaKeys.find((row) => row.id === large.id)?.parts).toBe(2)
    expect(BACKUP_TABLE_FRAME_TYPE.mediaKeys).toBe(BackupFrameType.Attachment)
    expect(BACKUP_TABLE_FRAME_TYPE.attachments).toBe(BackupFrameType.Attachment)

    const frames = buildBackupFrames({
      recordsByTable: { mediaKeys: built.mediaKeys, attachments: built.attachments },
      codec,
      key: backupKey
    })
    expect(frames.length).toBeGreaterThanOrEqual(2)
    expect(frames.every((frame) => frame.type === BackupFrameType.Attachment)).toBe(true)
    const salt = sodium.randombytes_buf(BACKUP_SALT_BYTES)
    const archive = buildBackupArchive({ frames, key: backupKey, crypto: cryptoBackend, salt })
    const dataBytes = small.data.length + large.data.length
    expect(archive.bytes.length).toBeGreaterThanOrEqual(dataBytes)
    expect(archive.bytes.length).toBeLessThan(dataBytes * 1.5 + 16 * 1024)

    const parsed = parseBackupArchive(archive.bytes, backupKey, cryptoBackend)
    const restoredTables = chunksToRecordsByTable(readBackupChunks(parsed.frames, codec))
    const target = createMemoryAttachmentStorage({ stale: new Uint8Array([1, 2, 3]) })
    const restored = await restoreBackupAttachmentTables({
      recordsByTable: restoredTables,
      key: backupKey,
      crypto: cryptoBackend,
      storage: target,
      sodium: sodiumLike
    })
    expect(restored.count).toBe(2)
    expect(restored.sampleId).toBe([small.id, large.id].sort()[0])
    expect([...target.data.keys()].sort()).toEqual([small.id, large.id].sort())
    expect(Array.from(target.data.get(small.id)!)).toEqual(Array.from(small.data))
    expect(Array.from(target.data.get(large.id)!)).toEqual(Array.from(large.data))
    expect(target.data.has('stale')).toBe(false)
    verifyAttachmentBlob(target.data.get(small.id)!, small.id, sodiumLike)
    verifyAttachmentBlob(target.data.get(large.id)!, large.id, sodiumLike)

    const reread = await readBackupAttachmentTables({
      storage: target,
      key: backupKey,
      crypto: cryptoBackend
    })
    expect(reread.mediaKeys.map((row) => row.id)).toEqual(built.mediaKeys.map((row) => row.id))
    expect(reread.mediaKeys.map((row) => Array.from(row.sealedKey))).toEqual(
      built.mediaKeys.map((row) => Array.from(row.sealedKey))
    )

    const writtenTables: Record<string, unknown[]>[] = []
    const report = await restoreFramedBackup({
      bytes: archive.bytes,
      key: backupKey,
      crypto: cryptoBackend,
      codec,
      store: {
        readTables: async () => ({}),
        writeTables: async (tables) => {
          writtenTables.push(tables)
        }
      }
    })
    expect(report.tables).toEqual({ mediaKeys: 2, attachments: 3 })
    expect(writtenTables[0]?.mediaKeys).toHaveLength(2)
    expect(writtenTables[0]?.attachments).toHaveLength(3)
  }, 30_000)

  it('rejects a malformed attachment table before the restore store writes anything', async () => {
    const backupKey = sodium.randombytes_buf(32)
    const frames = buildBackupFrames({
      recordsByTable: {
        mediaKeys: [
          {
            id: 'bad',
            nonce: new Uint8Array(24),
            sealedKey: new Uint8Array(59),
            size: 1,
            parts: 1,
            sha256: 'a'.repeat(64)
          }
        ],
        attachments: [
          {
            id: `${'A'.repeat(43)}:0`,
            attachmentId: 'A'.repeat(43),
            part: 0,
            data: new Uint8Array([1])
          }
        ]
      },
      codec,
      key: backupKey
    })
    const archive = buildBackupArchive({ frames, key: backupKey, crypto: cryptoBackend })
    let writes = 0
    await expect(
      restoreFramedBackup({
        bytes: archive.bytes,
        key: backupKey,
        crypto: cryptoBackend,
        codec,
        store: {
          readTables: async () => ({}),
          writeTables: async () => {
            writes += 1
          }
        }
      })
    ).rejects.toThrow(/invalid media key id/)
    expect(writes).toBe(0)
  })

  it('rejects a backup whose version 1 archive carries attachments with tamper/reorder/truncate', async () => {
    const backupKey = sodium.randombytes_buf(32)
    const small = encryptAttachment(plaintext(1024))
    const built = await buildBackupAttachmentRecords({
      attachments: [small],
      key: backupKey,
      crypto: cryptoBackend
    })
    const frames = buildBackupFrames({
      recordsByTable: { mediaKeys: built.mediaKeys, attachments: built.attachments },
      codec,
      key: backupKey
    })
    const archive = buildBackupArchive({ frames, key: backupKey, crypto: cryptoBackend })
    const tampered = archive.bytes.slice()
    tampered[BACKUP_HEADER_BYTES + 30] = tampered[BACKUP_HEADER_BYTES + 30]! ^ 0xff
    expect(() => parseBackupArchive(tampered, backupKey, cryptoBackend)).toThrow(BackupFormatError)
    expect(() =>
      parseBackupArchive(archive.bytes.slice(0, archive.bytes.length - 1), backupKey, cryptoBackend)
    ).toThrow(BackupFormatError)

    const a = { type: BackupFrameType.Attachment, payload: new Uint8Array(1024).fill(1) }
    const b = { type: BackupFrameType.Attachment, payload: new Uint8Array(1024).fill(2) }
    const two = buildBackupArchive({ frames: [a, b], key: backupKey, crypto: cryptoBackend })
    const half = (two.bytes.length - BACKUP_HEADER_BYTES) / 2
    expect(Number.isInteger(half)).toBe(true)
    const swapped = two.bytes.slice()
    swapped.set(two.bytes.subarray(BACKUP_HEADER_BYTES + half), BACKUP_HEADER_BYTES)
    swapped.set(
      two.bytes.subarray(BACKUP_HEADER_BYTES, BACKUP_HEADER_BYTES + half),
      BACKUP_HEADER_BYTES + half
    )
    expect(() => parseBackupArchive(swapped, backupKey, cryptoBackend)).toThrow(BackupFormatError)
  })
})

describe('backupAttachments: strict validation and tamper rejection', () => {
  async function fixture() {
    const backupKey = sodium.randombytes_buf(32)
    const attachment = encryptAttachment(plaintext(1500))
    const built = await buildBackupAttachmentRecords({
      attachments: [attachment],
      key: backupKey,
      crypto: cryptoBackend
    })
    return { backupKey, attachment, built }
  }

  it('rejects malformed media key and chunk records', async () => {
    const { backupKey, built } = await fixture()
    const valid = built.mediaKeys[0]!
    const chunk = built.attachments[0]!
    const media = (patch: Record<string, unknown>) => ({
      ...valid,
      ...patch
    })

    const cases: Array<[string, Record<string, unknown[]>]> = [
      ['extra field', { mediaKeys: [{ ...valid, extra: 1 }], attachments: [chunk] }],
      ['bad nonce', { mediaKeys: [media({ nonce: new Uint8Array(23) })], attachments: [chunk] }],
      [
        'bad sealedKey',
        { mediaKeys: [media({ sealedKey: new Uint8Array(10) })], attachments: [chunk] }
      ],
      ['bad size', { mediaKeys: [media({ size: 0 })], attachments: [chunk] }],
      [
        'oversized size',
        { mediaKeys: [media({ size: BACKUP_ATTACHMENT_MAX_BYTES + 1 })], attachments: [] }
      ],
      ['bad parts', { mediaKeys: [media({ parts: 2 })], attachments: [chunk] }],
      ['bad sha256', { mediaKeys: [media({ sha256: 'not-a-digest' })], attachments: [chunk] }],
      [
        'missing chunk table',
        {
          mediaKeys: [valid],
          attachments: [{ ...chunk, attachmentId: 'A'.repeat(43), id: `${'A'.repeat(43)}:0` }]
        }
      ],
      ['extra chunk field', { mediaKeys: [valid], attachments: [{ ...chunk, extra: 1 }] }],
      [
        'chunk id mismatch',
        { mediaKeys: [valid], attachments: [{ ...chunk, id: `${valid.id}:1` }] }
      ],
      [
        'oversized chunk',
        {
          mediaKeys: [
            media({
              size: BACKUP_ATTACHMENT_CHUNK_BYTES + 1,
              parts: 2,
              sha256: 'a'.repeat(64)
            })
          ],
          attachments: [{ ...chunk, data: new Uint8Array(BACKUP_ATTACHMENT_CHUNK_BYTES + 1) }]
        }
      ],
      ['missing chunk', { mediaKeys: [valid], attachments: [] }]
    ]

    for (const [label, tables] of cases) {
      await expect(
        restoreBackupAttachmentTables({
          recordsByTable: tables,
          key: backupKey,
          crypto: cryptoBackend,
          storage: createMemoryAttachmentStorage(),
          sodium: sodiumLike
        }),
        label
      ).rejects.toThrow(BackupFormatError)
    }
  })

  it('rejects incomplete tables, duplicate keys/chunks and wrong chunk lengths', async () => {
    const { backupKey, built } = await fixture()
    const valid = built.mediaKeys[0]!
    const chunk = built.attachments[0]!
    const run = (recordsByTable: Record<string, unknown[]>) =>
      restoreBackupAttachmentTables({
        recordsByTable,
        key: backupKey,
        crypto: cryptoBackend,
        storage: createMemoryAttachmentStorage(),
        sodium: sodiumLike
      })

    await expect(run({ mediaKeys: [valid] })).rejects.toThrow(/incomplete/)
    await expect(run({ attachments: [chunk] })).rejects.toThrow(/incomplete/)
    await expect(run({ mediaKeys: [valid, valid], attachments: [chunk] })).rejects.toThrow(
      /Duplicate/
    )
    await expect(run({ mediaKeys: [valid], attachments: [chunk, chunk] })).rejects.toThrow(
      /Duplicate/
    )
    await expect(
      run({ mediaKeys: [valid], attachments: [{ ...chunk, data: chunk.data.slice(1) }] })
    ).rejects.toThrow(/length|invalid chunk data/i)
  })

  it('rejects tampered sample checksum, media key seal and truncated blob, writing nothing', async () => {
    const backupKey = sodium.randombytes_buf(32)
    const attachment = encryptAttachment(plaintext(2048))
    const built = await buildBackupAttachmentRecords({
      attachments: [attachment],
      key: backupKey,
      crypto: cryptoBackend
    })
    const storage = createMemoryAttachmentStorage({ keep: new Uint8Array([9]) })
    const run = (recordsByTable: Record<string, unknown[]>) =>
      restoreBackupAttachmentTables({
        recordsByTable,
        key: backupKey,
        crypto: cryptoBackend,
        storage,
        sodium: sodiumLike
      })

    const clone = () => ({
      mediaKeys: built.mediaKeys.map((row) => ({
        ...row,
        nonce: new Uint8Array(row.nonce),
        sealedKey: new Uint8Array(row.sealedKey)
      })),
      attachments: built.attachments.map((row) => ({
        ...row,
        data: new Uint8Array(row.data)
      }))
    })

    const badHash = clone()
    badHash.mediaKeys[0]!.sha256 = '0'.repeat(64)
    await expect(run(badHash)).rejects.toThrow(/checksum/)
    expect([...storage.data.keys()]).toEqual(['keep'])

    const badSeal = clone()
    badSeal.mediaKeys[0]!.sealedKey[0] = badSeal.mediaKeys[0]!.sealedKey[0]! ^ 0xff
    await expect(run(badSeal)).rejects.toThrow(/authentication/)
    expect([...storage.data.keys()]).toEqual(['keep'])

    const badData = clone()
    badData.attachments[0]!.data[0] = badData.attachments[0]!.data[0]! ^ 0xff
    await expect(run(badData)).rejects.toThrow(/checksum/)
    expect([...storage.data.keys()]).toEqual(['keep'])

    await expect(
      restoreBackupAttachmentTables({
        recordsByTable: {},
        key: backupKey,
        crypto: cryptoBackend,
        storage,
        sodium: sodiumLike
      })
    ).resolves.toEqual({ count: 0, sampleId: null })

    expect(() =>
      verifyAttachmentBlob(attachment.data.slice(0, 10), attachment.id, sodiumLike)
    ).toThrow(BackupFormatError)
    const truncated = attachment.data.slice(0, attachment.data.length - 1)
    expect(() => verifyAttachmentBlob(truncated, attachment.id, sodiumLike)).toThrow(
      BackupFormatError
    )
  })
})
