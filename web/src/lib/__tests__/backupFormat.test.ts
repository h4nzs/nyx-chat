// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, beforeAll } from 'vitest'
import sodium from 'libsodium-wrappers'

import {
  BACKUP_FORMAT_VERSION,
  BACKUP_FRAME_LENGTH_BYTES,
  BACKUP_HEADER_BYTES,
  BACKUP_KDF_PARAMS,
  BACKUP_PADDING_BLOCK_BYTES,
  BACKUP_SALT_BYTES,
  BackupFormatError,
  BackupFrameType,
  buildBackupArchive,
  deriveBackupKey,
  libsodiumBackupCrypto,
  padBackupPayload,
  parseBackupArchive,
  readBackupHeader,
  unpadBackupPayload
} from '../backupFormat'

const TEST_KDF = { ...BACKUP_KDF_PARAMS, memorySize: 64, iterations: 2 } as const

let cryptoBackend: ReturnType<typeof libsodiumBackupCrypto>

beforeAll(async () => {
  await sodium.ready
  cryptoBackend = libsodiumBackupCrypto(
    sodium as unknown as Parameters<typeof libsodiumBackupCrypto>[0]
  )
})

const PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
const encoder = new TextEncoder()
const bytes = (s: string) => encoder.encode(s)

async function keyFor(salt: Uint8Array, phrase = PHRASE): Promise<Uint8Array> {
  return deriveBackupKey(phrase, salt, TEST_KDF)
}

const sampleFrames = () => [
  { type: BackupFrameType.Account, payload: bytes('{"username":"han"}') },
  { type: BackupFrameType.Contacts, payload: bytes('[{"userId":"u1"}]') },
  { type: BackupFrameType.Message, payload: new Uint8Array(2000).fill(7) }
]

describe('backupFormat: roundtrip & strict validation', () => {
  it('build → parse returns identical frames (type, order, byte-for-byte content)', async () => {
    const frames = sampleFrames()
    const salt = sodium.randombytes_buf(BACKUP_SALT_BYTES)
    const key = await keyFor(salt)
    const archive = buildBackupArchive({ frames, key, crypto: cryptoBackend, salt })

    expect(readBackupHeader(archive.bytes).frameCount).toBe(frames.length)
    expect(readBackupHeader(archive.bytes).formatVersion).toBe(BACKUP_FORMAT_VERSION)

    const parsed = parseBackupArchive(archive.bytes, key, cryptoBackend)
    expect(parsed.frames.map((f) => f.type)).toEqual(frames.map((f) => f.type))
    parsed.frames.forEach((frame, i) => {
      expect(Array.from(frame.payload)).toEqual(Array.from(frames[i]!.payload))
    })
    expect(Array.from(parsed.salt)).toEqual(Array.from(salt))
  })

  it('tampering one ciphertext byte → BackupFormatError', async () => {
    const salt = sodium.randombytes_buf(BACKUP_SALT_BYTES)
    const key = await keyFor(salt)
    const archive = buildBackupArchive({ frames: sampleFrames(), key, crypto: cryptoBackend, salt })

    const tampered = archive.bytes.slice()
    tampered[BACKUP_HEADER_BYTES + 40] = tampered[BACKUP_HEADER_BYTES + 40]! ^ 0x01
    expect(() => parseBackupArchive(tampered, key, cryptoBackend)).toThrow(BackupFormatError)
  })

  it('wrong key (different salt) → fails, not garbage data', async () => {
    const salt = sodium.randombytes_buf(BACKUP_SALT_BYTES)
    const key = await keyFor(salt)
    const archive = buildBackupArchive({ frames: sampleFrames(), key, crypto: cryptoBackend, salt })

    const wrongKey = await keyFor(sodium.randombytes_buf(BACKUP_SALT_BYTES))
    expect(() => parseBackupArchive(archive.bytes, wrongKey, cryptoBackend)).toThrow(
      /Frame authentication failed/
    )
  })

  it('truncate: cut the last byte → fails; drop the entire last frame → fails', async () => {
    const salt = sodium.randombytes_buf(BACKUP_SALT_BYTES)
    const key = await keyFor(salt)
    const frames = sampleFrames()
    const archive = buildBackupArchive({ frames, key, crypto: cryptoBackend, salt })

    expect(() =>
      parseBackupArchive(archive.bytes.slice(0, archive.bytes.length - 1), key, cryptoBackend)
    ).toThrow(BackupFormatError)

    const twoFrames = buildBackupArchive({
      frames: frames.slice(0, 2),
      key,
      crypto: cryptoBackend,
      salt
    })
    const frankenstein = new Uint8Array(archive.bytes.length)
    frankenstein.set(twoFrames.bytes, 0)
    frankenstein[6] = 0
    frankenstein[7] = 3
    expect(() => parseBackupArchive(frankenstein, key, cryptoBackend)).toThrow(BackupFormatError)
  })

  it('reorder: swap two equal-sized frames → fails (AAD binds the index)', async () => {
    const salt = sodium.randombytes_buf(BACKUP_SALT_BYTES)
    const key = await keyFor(salt)
    const a = { type: BackupFrameType.Conversation, payload: bytes('conv-a') }
    const b = { type: BackupFrameType.Conversation, payload: bytes('conv-b') }
    const archive = buildBackupArchive({ frames: [a, b], key, crypto: cryptoBackend, salt })

    const frameSize = archive.bytes.length - BACKUP_HEADER_BYTES
    expect(frameSize % 2).toBe(0)

    const swapped = archive.bytes.slice()
    swapped.set(archive.bytes.subarray(BACKUP_HEADER_BYTES + frameSize / 2), BACKUP_HEADER_BYTES)
    swapped.set(
      archive.bytes.subarray(BACKUP_HEADER_BYTES, BACKUP_HEADER_BYTES + frameSize / 2),
      BACKUP_HEADER_BYTES + frameSize / 2
    )
    expect(() => parseBackupArchive(swapped, key, cryptoBackend)).toThrow(BackupFormatError)
  })

  it('header: wrong magic/version is rejected without needing a key', async () => {
    const salt = sodium.randombytes_buf(BACKUP_SALT_BYTES)
    const key = await keyFor(salt)
    const archive = buildBackupArchive({ frames: sampleFrames(), key, crypto: cryptoBackend, salt })

    const wrongMagic = archive.bytes.slice()
    wrongMagic[0] = 0x58
    expect(() => readBackupHeader(wrongMagic)).toThrow(/Not a NYX backup file/)

    const wrongVersion = archive.bytes.slice()
    wrongVersion[4] = 99
    expect(() => readBackupHeader(wrongVersion)).toThrow(/Backup format version not supported/)

    expect(() => readBackupHeader(archive.bytes.slice(0, 10))).toThrow(/too short/i)
  })

  it('extra data after the last frame is rejected (anti-smuggling)', async () => {
    const salt = sodium.randombytes_buf(BACKUP_SALT_BYTES)
    const key = await keyFor(salt)
    const archive = buildBackupArchive({ frames: sampleFrames(), key, crypto: cryptoBackend, salt })
    const padded = new Uint8Array(archive.bytes.length + 8)
    padded.set(archive.bytes, 0)
    expect(() => parseBackupArchive(padded, key, cryptoBackend)).toThrow(
      /Extra data after the last frame/
    )
  })
})

describe('backupFormat: padding hides the size', () => {
  it('10-byte and 1000-byte payloads produce frames of the SAME length', async () => {
    const salt = sodium.randombytes_buf(BACKUP_SALT_BYTES)
    const key = await keyFor(salt)
    const small = buildBackupArchive({
      frames: [{ type: BackupFrameType.Message, payload: bytes('1234567890') }],
      key,
      crypto: cryptoBackend,
      salt
    })
    const large = buildBackupArchive({
      frames: [{ type: BackupFrameType.Message, payload: new Uint8Array(1000).fill(3) }],
      key,
      crypto: cryptoBackend,
      salt
    })
    expect(small.bytes.length).toBe(large.bytes.length)
    expect(small.bytes.length).toBe(
      BACKUP_HEADER_BYTES + 1 + 4 + 24 + 4 + BACKUP_PADDING_BLOCK_BYTES + 16
    )
  })

  it('padding: roundtrip exact and over-one-block payloads; non-zero padding is rejected', () => {
    const exact = new Uint8Array(BACKUP_PADDING_BLOCK_BYTES - BACKUP_FRAME_LENGTH_BYTES).fill(9)
    expect(Array.from(unpadBackupPayload(padBackupPayload(exact)))).toEqual(Array.from(exact))

    const bigger = new Uint8Array(BACKUP_PADDING_BLOCK_BYTES + 5).fill(1)
    expect(padBackupPayload(bigger).length).toBe(BACKUP_PADDING_BLOCK_BYTES * 2)
    expect(Array.from(unpadBackupPayload(padBackupPayload(bigger)))).toEqual(Array.from(bigger))

    const broken = padBackupPayload(bytes('halo'))
    broken[broken.length - 1] = 1
    expect(() => unpadBackupPayload(broken)).toThrow(/Frame padding is not zero/)
  })
})

describe('backupFormat: KDF dipin', () => {
  it('production parameters = 128 MB / t=4 / p=1 / 32 bytes (same as the vault)', () => {
    expect(BACKUP_KDF_PARAMS).toEqual({
      memorySize: 131072,
      iterations: 4,
      parallelism: 1,
      hashLength: 32
    })
  })

  it('KDF is deterministic for the same (phrase, salt), and sensitive to salt & phrase', async () => {
    const salt = sodium.randombytes_buf(BACKUP_SALT_BYTES)
    const k1 = await deriveBackupKey(PHRASE, salt, TEST_KDF)
    const k2 = await deriveBackupKey(PHRASE, salt, TEST_KDF)
    expect(k1.length).toBe(32)
    expect(Array.from(k1)).toEqual(Array.from(k2))

    const otherSalt = await deriveBackupKey(
      PHRASE,
      sodium.randombytes_buf(BACKUP_SALT_BYTES),
      TEST_KDF
    )
    expect(Array.from(otherSalt)).not.toEqual(Array.from(k1))

    const otherPhrase = await deriveBackupKey(
      'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
      salt,
      TEST_KDF
    )
    expect(Array.from(otherPhrase)).not.toEqual(Array.from(k1))
  })

  it('too-short salt is rejected (Argon2 needs at least 8 bytes)', async () => {
    await expect(deriveBackupKey(PHRASE, new Uint8Array(4), TEST_KDF)).rejects.toThrow(
      BackupFormatError
    )
  })

  it('archive with no frames / wrong-length key is rejected', async () => {
    const salt = sodium.randombytes_buf(BACKUP_SALT_BYTES)
    const key = await keyFor(salt)
    expect(() => buildBackupArchive({ frames: [], key, crypto: cryptoBackend, salt })).toThrow(
      /no frames/
    )
    expect(() =>
      buildBackupArchive({
        frames: [{ type: BackupFrameType.Account, payload: bytes('x') }],
        key: new Uint8Array(16),
        crypto: cryptoBackend,
        salt
      })
    ).toThrow(/Wrong backup key length/)
  })
})
