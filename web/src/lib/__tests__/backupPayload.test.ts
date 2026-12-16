// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, beforeAll } from 'vitest'
import sodium from 'libsodium-wrappers'

import {
  BACKUP_KDF_PARAMS,
  BACKUP_MAX_FRAMES,
  BACKUP_SALT_BYTES,
  BackupFormatError,
  BackupFrameType,
  buildBackupArchive,
  deriveBackupKey,
  libsodiumBackupCrypto,
  parseBackupArchive
} from '../backupFormat'
import {
  BACKUP_TABLE_FRAME_TYPE,
  buildBackupFrames,
  chunksToRecordsByTable,
  decodeBackupValue,
  encodeBackupValue,
  libsodiumBackupValueCodec,
  readBackupChunks,
  scrambleBackupFrames,
  type BackupValueCodec
} from '../backupPayload'

const TEST_KDF = { ...BACKUP_KDF_PARAMS, memorySize: 64, iterations: 2 } as const
const PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank yellow'

let codec: BackupValueCodec
let cryptoBackend: ReturnType<typeof libsodiumBackupCrypto>

beforeAll(async () => {
  await sodium.ready
  codec = libsodiumBackupValueCodec(
    sodium as unknown as Parameters<typeof libsodiumBackupValueCodec>[0]
  )
  cryptoBackend = libsodiumBackupCrypto(
    sodium as unknown as Parameters<typeof libsodiumBackupCrypto>[0]
  )
})

function normalize(value: unknown): unknown {
  if (ArrayBuffer.isView(value))
    return Array.from(
      new Uint8Array(
        (value as ArrayBufferView).buffer,
        (value as ArrayBufferView).byteOffset,
        (value as ArrayBufferView).byteLength
      )
    )
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return value.map(normalize)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, normalize(v)])
    )
  }
  return value
}

const sampleRecords = () => ({
  identityKeys: [
    { userId: 'u2', key: 'b' },
    { userId: 'u1', key: 'a' }
  ],
  sessionKeys: [
    {
      storageKey: 'c1_s1',
      conversationId: 'c1',
      sessionId: 's1',
      key: new Uint8Array([1, 2, 3, 250])
    }
  ],
  conversations: [{ id: 'c1', isGroup: false, participants: 'ENC1:xxx' }],
  messages: [
    {
      id: 'm1',
      conversationId: 'c1',
      content: 'ENC1:abc',
      createdAt: '2026-10-11T00:00:00.000Z',
      seq: 7
    }
  ],
  kvStore: [{ key: 'locale', value: 'id' }]
})

async function freshKey(): Promise<Uint8Array> {
  return deriveBackupKey(PHRASE, sodium.randombytes_buf(BACKUP_SALT_BYTES), TEST_KDF)
}

describe('backupPayload: roundtrip through a real archive', () => {
  it('keeps Uint8Array, Date, and ENC1 values as-is', async () => {
    const salt = sodium.randombytes_buf(BACKUP_SALT_BYTES)
    const key = await deriveBackupKey(PHRASE, salt, TEST_KDF)
    const records = sampleRecords()

    const frames = buildBackupFrames({ recordsByTable: records, codec })
    const archive = buildBackupArchive({ frames, key, crypto: cryptoBackend, salt })
    const parsed = parseBackupArchive(archive.bytes, key, cryptoBackend)
    const restored = chunksToRecordsByTable(readBackupChunks(parsed.frames, codec))

    const asKeyed = (rows: unknown[], keyPath: string) =>
      (normalize(rows) as Array<Record<string, unknown>>)
        .map((row) => JSON.stringify(row[keyPath]) + '|' + JSON.stringify(row))
        .sort()
    expect(asKeyed(restored.identityKeys!, 'userId')).toEqual(
      asKeyed(records.identityKeys, 'userId')
    )
    expect(asKeyed(restored.sessionKeys!, 'storageKey')).toEqual(
      asKeyed(records.sessionKeys, 'storageKey')
    )
    expect(asKeyed(restored.conversations!, 'id')).toEqual(asKeyed(records.conversations, 'id'))
    expect(asKeyed(restored.messages!, 'id')).toEqual(asKeyed(records.messages, 'id'))
    expect(asKeyed(restored.kvStore!, 'key')).toEqual(asKeyed(records.kvStore, 'key'))

    const keyBytes = (restored.sessionKeys![0] as { key: Uint8Array }).key
    expect(keyBytes).toBeInstanceOf(Uint8Array)
    expect(Array.from(keyBytes)).toEqual([1, 2, 3, 250])
  })

  it('each frame has the type of its source table', () => {
    const frames = buildBackupFrames({ recordsByTable: sampleRecords(), codec })
    const types = new Set(frames.map((frame) => frame.type))
    expect(types).toEqual(
      new Set([
        BackupFrameType.Account,
        BackupFrameType.Conversation,
        BackupFrameType.Message,
        BackupFrameType.Settings
      ])
    )
    expect(BACKUP_TABLE_FRAME_TYPE.kvStore).toBe(BackupFrameType.Settings)
  })
})

describe('backupPayload: determinisme & chunking', () => {
  it('input order does not change the generated frames', () => {
    const forward = sampleRecords()
    const reversed = {
      ...forward,
      identityKeys: [...forward.identityKeys].reverse(),
      messages: [...forward.messages].reverse()
    }
    const a = buildBackupFrames({ recordsByTable: forward, codec })
    const b = buildBackupFrames({ recordsByTable: reversed, codec })
    expect(b.map((f) => Array.from(f.payload))).toEqual(a.map((f) => Array.from(f.payload)))
  })

  it('many rows are split across frames without data loss', async () => {
    const many = Array.from({ length: 50 }, (_, i) => ({
      id: `m${String(i).padStart(3, '0')}`,
      conversationId: 'c1',
      content: `ENC1:${i}`,
      createdAt: '2026-10-11T00:00:00.000Z'
    }))
    const frames = buildBackupFrames({ recordsByTable: { messages: many }, codec, chunkBytes: 200 })
    expect(frames.length).toBeGreaterThan(1)

    const salt = sodium.randombytes_buf(BACKUP_SALT_BYTES)
    const key = await deriveBackupKey(PHRASE, salt, TEST_KDF)
    const archive = buildBackupArchive({ frames, key, crypto: cryptoBackend, salt })
    const restored = chunksToRecordsByTable(
      readBackupChunks(parseBackupArchive(archive.bytes, key, cryptoBackend).frames, codec)
    )
    expect(restored.messages).toHaveLength(50)
    expect((restored.messages![49] as { id: string }).id).toBe('m049')
  })

  it('rejects an archive without rows and an unreasonable chunk threshold', () => {
    expect(() => buildBackupFrames({ recordsByTable: {}, codec })).toThrow(BackupFormatError)
    expect(() =>
      buildBackupFrames({ recordsByTable: sampleRecords(), codec, chunkBytes: 8 })
    ).toThrow(BackupFormatError)
    expect(BACKUP_MAX_FRAMES).toBe(65535)
  })
})

describe('backupPayload: scramble deterministik', () => {
  it('shuffles the order but is reproducible, and re-export is byte-identical', async () => {
    const key = await freshKey()
    const records = {
      messages: Array.from({ length: 30 }, (_, i) => ({
        id: `m${String(i).padStart(2, '0')}`,
        conversationId: 'c1',
        content: 'x'
      }))
    }
    const plain = buildBackupFrames({ recordsByTable: records, codec, chunkBytes: 128 })
    const scrambled = buildBackupFrames({
      recordsByTable: records,
      codec,
      key,
      scramble: true,
      chunkBytes: 128
    })
    expect(plain.length).toBeGreaterThan(1)

    const scrambledAgain = buildBackupFrames({
      recordsByTable: records,
      codec,
      key,
      scramble: true,
      chunkBytes: 128
    })
    expect(scrambledAgain.map((f) => Array.from(f.payload))).toEqual(
      scrambled.map((f) => Array.from(f.payload))
    )

    const plainOrder = plain.map((f) => Array.from(f.payload).join(','))
    const scramOrder = scrambled.map((f) => Array.from(f.payload).join(','))
    expect(scramOrder).not.toEqual(plainOrder)
    expect([...scramOrder].sort()).toEqual([...plainOrder].sort())

    const otherKey = await freshKey()
    const otherScramble = buildBackupFrames({
      recordsByTable: records,
      codec,
      key: otherKey,
      scramble: true,
      chunkBytes: 128
    })
    expect(otherScramble.map((f) => Array.from(f.payload).join(','))).not.toEqual(scramOrder)
  })

  it('scramble without a key is rejected', () => {
    expect(() =>
      scrambleBackupFrames([{ type: BackupFrameType.Message, payload: new Uint8Array([1]) }])
    ).toThrow(BackupFormatError)
  })
})

describe('backupPayload: strict validation', () => {
  it('unknown tables are rejected at build time', () => {
    expect(() => buildBackupFrames({ recordsByTable: { notATable: [{ id: 1 }] }, codec })).toThrow(
      BackupFormatError
    )
  })

  it('unsupported value types are rejected, not silently dropped', () => {
    expect(() => encodeBackupValue({ fn: () => 1 }, codec)).toThrow(BackupFormatError)
    expect(() => encodeBackupValue({ big: 1n }, codec)).toThrow(BackupFormatError)
  })

  it('unknown value markers are rejected at decode time', () => {
    expect(() => decodeBackupValue({ __type: 'Whatever', data: 'x' }, codec)).toThrow(
      BackupFormatError
    )
  })

  it('chunks with an unknown table / mismatched frame type / broken JSON are rejected', () => {
    const encoder = new TextEncoder()
    const frame = (payload: string) => ({
      type: BackupFrameType.Message,
      payload: encoder.encode(payload)
    })

    expect(() =>
      readBackupChunks([frame(JSON.stringify({ table: 'notATable', records: [] }))], codec)
    ).toThrow(BackupFormatError)
    expect(() =>
      readBackupChunks([frame(JSON.stringify({ table: 'kvStore', records: [] }))], codec)
    ).toThrow(BackupFormatError)
    expect(() => readBackupChunks([frame('not json')], codec)).toThrow(BackupFormatError)
    expect(() => readBackupChunks([frame(JSON.stringify({ table: 'kvStore' }))], codec)).toThrow(
      BackupFormatError
    )
  })

  it('non-ASCII text survives (local realm UTF-8 encoder)', () => {
    const payload = { name: 'Han — 漢字 🚀', nested: ['é', 'ü'] }
    const decoded = decodeBackupValue(encodeBackupValue(payload, codec), codec)
    expect(decoded).toEqual(payload)
  })
})
