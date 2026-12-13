// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import {
  BACKUP_MAX_FRAMES,
  BACKUP_MAX_PAYLOAD_BYTES,
  BackupFormatError,
  type BackupFrameInput,
  type BackupFrameOutput,
  BackupFrameType,
} from './backupFormat';

export interface BackupValueCodec {
  encodeBytes(bytes: Uint8Array): string;
  decodeBytes(text: string): Uint8Array;
}

export interface SodiumBase64Like {
  to_base64(data: Uint8Array, variant?: number): string;
  from_base64(data: string, variant?: number): Uint8Array;
  base64_variants: { URLSAFE_NO_PADDING: number };
}

export function libsodiumBackupValueCodec(sodium: SodiumBase64Like): BackupValueCodec {
  return {
    encodeBytes: (bytes) => sodium.to_base64(bytes, sodium.base64_variants.URLSAFE_NO_PADDING),
    decodeBytes: (text) => sodium.from_base64(text, sodium.base64_variants.URLSAFE_NO_PADDING),
  };
}

const TAGGED_UINT8 = 'Uint8Array';
const TAGGED_DATE = 'Date';

const MAX_VALUE_DEPTH = 32;

export const BACKUP_CHUNK_BYTES = 256 * 1024;

export const BACKUP_TABLE_FRAME_TYPE: Readonly<Record<string, BackupFrameType>> = {
  identityKeys: BackupFrameType.Account,
  preKeys: BackupFrameType.Account,
  sessionKeys: BackupFrameType.Account,
  ratchetSessions: BackupFrameType.Account,
  pqDrSessionsV2: BackupFrameType.Account,
  contacts: BackupFrameType.Contacts,
  conversations: BackupFrameType.Conversation,
  groupKeys: BackupFrameType.Conversation,
  groupSenderStates: BackupFrameType.Conversation,
  groupReceiverStates: BackupFrameType.Conversation,
  groupSkippedKeys: BackupFrameType.Conversation,
  groupCachedParticipants: BackupFrameType.Conversation,
  messages: BackupFrameType.Message,
  messageKeys: BackupFrameType.Message,
  skippedKeys: BackupFrameType.Message,
  pendingHeaders: BackupFrameType.Message,
  offlineQueue: BackupFrameType.Message,
  storyKeys: BackupFrameType.Story,
  kvStore: BackupFrameType.Settings,
  profileCache: BackupFrameType.Settings,
  sqliteMeta: BackupFrameType.Settings,
  sqliteKv: BackupFrameType.Settings,
  sqliteMessages: BackupFrameType.Message,
};

export const BACKUP_TABLE_ORDER: readonly string[] = Object.keys(BACKUP_TABLE_FRAME_TYPE);

export const BACKUP_TABLE_KEY_PATH: Readonly<Record<string, string>> = {
  messages: 'id',
  messageKeys: 'messageId',
  storyKeys: 'storyId',
  offlineQueue: 'tempId',
  identityKeys: 'userId',
  groupReceiverStates: 'id',
  groupSkippedKeys: 'key',
  sessionKeys: 'storageKey',
  groupKeys: 'conversationId',
  preKeys: 'keyId',
  ratchetSessions: 'conversationId',
  groupSenderStates: 'conversationId',
  skippedKeys: 'headerKey',
  pendingHeaders: 'conversationId',
  pqDrSessionsV2: 'id',
  kvStore: 'key',
  contacts: 'userId',
  conversations: 'id',
  profileCache: 'id',
  groupCachedParticipants: 'conversationId',
  sqliteMeta: 'key',
  sqliteKv: 'key',
  sqliteMessages: 'id',
};

const KNOWN_FRAME_TYPES = new Set<number>([
  BackupFrameType.Account,
  BackupFrameType.Contacts,
  BackupFrameType.Conversation,
  BackupFrameType.Message,
  BackupFrameType.Story,
  BackupFrameType.Settings,
  BackupFrameType.Tombstone,
]);

function utf8Encode(text: string): Uint8Array {
  const raw = new TextEncoder().encode(text);
  return raw.constructor === Uint8Array ? raw : new Uint8Array(raw);
}

function utf8Decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

export function encodeBackupValue(value: unknown, codec: BackupValueCodec, depth = 0): unknown {
  if (depth > MAX_VALUE_DEPTH) throw new BackupFormatError('Struktur payload terlalu dalam');
  if (value === null || value === undefined) return value;
  if (value instanceof ArrayBuffer) {
    return { __type: TAGGED_UINT8, data: codec.encodeBytes(new Uint8Array(value)) };
  }
  if (ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView;
    return {
      __type: TAGGED_UINT8,
      data: codec.encodeBytes(new Uint8Array(view.buffer, view.byteOffset, view.byteLength)),
    };
  }
  if (value instanceof Date) return { __type: TAGGED_DATE, data: value.toISOString() };
  if (Array.isArray(value)) return value.map((item) => encodeBackupValue(item, codec, depth + 1));

  const type = typeof value;
  if (type === 'function' || type === 'symbol' || type === 'bigint') {
    throw new BackupFormatError(`Tipe nilai tidak didukung backup: ${type}`);
  }
  if (type === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = encodeBackupValue(item, codec, depth + 1);
    }
    return out;
  }
  return value;
}

export function decodeBackupValue(value: unknown, codec: BackupValueCodec, depth = 0): unknown {
  if (depth > MAX_VALUE_DEPTH) throw new BackupFormatError('Struktur payload terlalu dalam');
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((item) => decodeBackupValue(item, codec, depth + 1));

  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (record.__type === TAGGED_UINT8) {
      if (typeof record.data !== 'string') throw new BackupFormatError('Nilai Uint8Array tanpa data');
      return codec.decodeBytes(record.data);
    }
    if (record.__type === TAGGED_DATE) {
      if (typeof record.data !== 'string') throw new BackupFormatError('Nilai Date tanpa data');
      const date = new Date(record.data);
      if (Number.isNaN(date.getTime())) throw new BackupFormatError('Nilai Date tidak sah');
      return date;
    }
    if ('__type' in record) throw new BackupFormatError(`Penanda nilai tidak dikenal: ${String(record.__type)}`);
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) {
      out[key] = decodeBackupValue(item, codec, depth + 1);
    }
    return out;
  }
  return value;
}

function recordSortKey(table: string, record: unknown): string {
  const keyPath = BACKUP_TABLE_KEY_PATH[table]!;
  const value = (record as Record<string, unknown> | null)?.[keyPath];
  if (value === undefined || value === null) {
    throw new BackupFormatError(`Catatan tanpa kunci '${keyPath}' di tabel '${table}'`);
  }
  return typeof value === 'number' ? `#${String(value).padStart(16, '0')}` : `s${String(value)}`;
}

export interface BackupChunk {
  table: string;
  records: unknown[];
  k?: string;
}

export interface BuildBackupFramesOptions {
  recordsByTable: Record<string, unknown[] | undefined>;
  codec: BackupValueCodec;
  chunkBytes?: number;
  key?: Uint8Array;
  scramble?: boolean;
  marker?: string;
}

export function buildBackupFrames(opts: BuildBackupFramesOptions): BackupFrameInput[] {
  const { recordsByTable, codec } = opts;
  const chunkBytes = opts.chunkBytes ?? BACKUP_CHUNK_BYTES;
  if (!Number.isFinite(chunkBytes) || chunkBytes < 128) {
    throw new BackupFormatError('Ambang chunk terlalu kecil');
  }

  for (const table of Object.keys(recordsByTable)) {
    if (recordsByTable[table] === undefined) continue;
    if (!(table in BACKUP_TABLE_FRAME_TYPE)) {
      throw new BackupFormatError(`Tabel tidak dikenal untuk backup: ${table}`);
    }
  }

  const frames: BackupFrameInput[] = [];

  for (const table of BACKUP_TABLE_ORDER) {
    const records = recordsByTable[table];
    if (!records || records.length === 0) continue;
    const type = BACKUP_TABLE_FRAME_TYPE[table]!;
    const sorted = records
      .map((record) => ({ record, sortKey: recordSortKey(table, record) }))
      .sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0))
      .map((entry) => entry.record);

    let chunk: unknown[] = [];
    let chunkSize = 0;
    const flush = () => {
      if (chunk.length === 0) return;
      const payload: BackupChunk = {
        table,
        records: chunk,
        ...(opts.marker ? { k: opts.marker } : {}),
      };
      frames.push({ type, payload: utf8Encode(JSON.stringify(payload)) });
      chunk = [];
      chunkSize = 0;
    };

    for (const record of sorted) {
      const encoded = encodeBackupValue(record, codec);
      const size = JSON.stringify(encoded).length;
      if (size > BACKUP_MAX_PAYLOAD_BYTES) {
        throw new BackupFormatError(`Catatan di '${table}' terlalu besar untuk satu frame`);
      }
      if (chunk.length > 0 && chunkSize + size > chunkBytes) flush();
      chunk.push(encoded);
      chunkSize += size;
    }
    flush();
  }

  if (frames.length === 0) throw new BackupFormatError('Tidak ada catatan untuk di-backup');
  if (frames.length > BACKUP_MAX_FRAMES) {
    throw new BackupFormatError(
      `Terlalu banyak frame (${frames.length} > ${BACKUP_MAX_FRAMES}); naikkan ambang chunk`
    );
  }

  return opts.scramble ? scrambleBackupFrames(frames, opts.key) : frames;
}

export function scrambleBackupFrames(frames: BackupFrameInput[], key?: Uint8Array): BackupFrameInput[] {
  if (!key || key.length === 0) throw new BackupFormatError('Scramble butuh kunci backup');
  const out = frames.slice();
  let state = 0x811c9dc5;
  for (const byte of key) {
    state ^= byte;
    state = Math.imul(state, 0x01000193) >>> 0;
  }
  state ^= out.length >>> 0;
  const next = (): number => {
    state ^= state << 13; state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5; state >>>= 0;
    return state;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = next() % (i + 1);
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}

export function readBackupChunk(frame: BackupFrameOutput, codec: BackupValueCodec): BackupChunk {
  if (!KNOWN_FRAME_TYPES.has(frame.type)) {
    throw new BackupFormatError(`Jenis frame tidak dikenal: ${frame.type}`);
  }
  if (frame.payload.length > BACKUP_MAX_PAYLOAD_BYTES) {
    throw new BackupFormatError('Payload frame melebihi batas');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decode(frame.payload));
  } catch {
    throw new BackupFormatError('Payload frame bukan JSON yang sah');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BackupFormatError('Payload frame bukan objek chunk');
  }
  const chunk = parsed as { table?: unknown; records?: unknown; k?: unknown };
  if (typeof chunk.table !== 'string' || !(chunk.table in BACKUP_TABLE_FRAME_TYPE)) {
    throw new BackupFormatError(`Chunk menunjuk tabel tidak dikenal: ${String(chunk.table)}`);
  }
  if (!Array.isArray(chunk.records)) throw new BackupFormatError('Chunk tanpa daftar records');
  let marker: string | undefined;
  if (chunk.k !== undefined) {
    if (typeof chunk.k !== 'string' || chunk.k.length === 0 || chunk.k.length > 32) {
      throw new BackupFormatError('Penanda jenis arsip tidak sah');
    }
    marker = chunk.k;
  }
  const expectedType = BACKUP_TABLE_FRAME_TYPE[chunk.table]!;
  if (frame.type !== expectedType) {
    throw new BackupFormatError(`Tipe frame tidak cocok dengan tabel '${chunk.table}'`);
  }
  return {
    table: chunk.table,
    records: chunk.records.map((record) => decodeBackupValue(record, codec)),
    ...(marker ? { k: marker } : {}),
  };
}

export function readBackupChunks(frames: BackupFrameOutput[], codec: BackupValueCodec): BackupChunk[] {
  return frames.map((frame) => readBackupChunk(frame, codec));
}

export function chunksToRecordsByTable(chunks: BackupChunk[]): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const chunk of chunks) {
    if (!out[chunk.table]) out[chunk.table] = [];
    out[chunk.table]!.push(...chunk.records);
  }
  return out;
}
