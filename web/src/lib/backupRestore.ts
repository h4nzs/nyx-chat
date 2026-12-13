// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import {
  BACKUP_KDF_PARAMS,
  BackupFormatError,
  buildBackupArchive,
  deriveBackupKey,
  parseBackupArchive,
  readBackupHeader,
  type BackupCryptoBackend,
  type BackupKdfParams,
} from './backupFormat';
import {
  BACKUP_TABLE_ORDER,
  buildBackupFrames,
  readBackupChunk,
  type BackupValueCodec,
} from './backupPayload';

export type BackupProgress = (done: number, total: number) => void;

export function normalizeBackupPhrase(phrase: string): string {
  return phrase.trim().toLowerCase();
}

export interface BackupStore {
  readTables(
    tables?: readonly string[],
    onProgress?: BackupProgress
  ): Promise<Record<string, unknown[]>>;
  writeTables(
    recordsByTable: Record<string, unknown[]>,
    onProgress?: BackupProgress
  ): Promise<void>;
}

export interface CreateBackupReport {
  bytes: Uint8Array;
  salt: Uint8Array;
  size: number;
  frameCount: number;
  records: number;
  tables: Record<string, number>;
}

export interface RestoreBackupReport {
  formatVersion: number;
  frameCount: number;
  size: number;
  records: number;
  tables: Record<string, number>;
}

export interface CreateBackupOptions {
  store: BackupStore;
  key: Uint8Array;
  crypto: BackupCryptoBackend;
  codec: BackupValueCodec;
  salt?: Uint8Array;
  scramble?: boolean;
  chunkBytes?: number;
  tables?: readonly string[];
  onProgress?: BackupProgress;
  marker?: string;
}

export async function createFramedBackup(opts: CreateBackupOptions): Promise<CreateBackupReport> {
  const tables = opts.tables ?? BACKUP_TABLE_ORDER;
  const recordsByTable = await opts.store.readTables(tables, opts.onProgress);

  const frames = buildBackupFrames({
    recordsByTable,
    codec: opts.codec,
    chunkBytes: opts.chunkBytes,
    key: opts.key,
    scramble: opts.scramble ?? true,
    ...(opts.marker ? { marker: opts.marker } : {}),
  });

  const archive = buildBackupArchive({
    frames,
    key: opts.key,
    crypto: opts.crypto,
    salt: opts.salt,
  });

  const tableCounts: Record<string, number> = {};
  let records = 0;
  for (const [table, rows] of Object.entries(recordsByTable)) {
    if (!rows || rows.length === 0) continue;
    tableCounts[table] = rows.length;
    records += rows.length;
  }

  return {
    bytes: archive.bytes,
    salt: archive.salt,
    size: archive.bytes.length,
    frameCount: frames.length,
    records,
    tables: tableCounts,
  };
}

export interface RestoreBackupOptions {
  store: BackupStore;
  bytes: Uint8Array;
  key: Uint8Array;
  crypto: BackupCryptoBackend;
  codec: BackupValueCodec;
  onProgress?: BackupProgress;
}

export async function restoreFramedBackup(opts: RestoreBackupOptions): Promise<RestoreBackupReport> {
  const { frameCount, formatVersion } = readBackupHeader(opts.bytes);
  const { frames } = parseBackupArchive(opts.bytes, opts.key, opts.crypto);

  const recordsByTable: Record<string, unknown[]> = {};
  const tableCounts: Record<string, number> = {};
  let records = 0;

  for (let i = 0; i < frames.length; i++) {
    const chunk = readBackupChunk(frames[i]!, opts.codec);
    if (chunk.k) {
      throw new BackupFormatError(
        'Arsip ini arsip riwayat perangkat (bukan backup .nyxbak) — buka lewat alur tautan perangkat'
      );
    }
    if (!recordsByTable[chunk.table]) recordsByTable[chunk.table] = [];
    recordsByTable[chunk.table]!.push(...chunk.records);
    records += chunk.records.length;
    tableCounts[chunk.table] = (tableCounts[chunk.table] ?? 0) + chunk.records.length;
    opts.onProgress?.(i + 1, frames.length);
  }

  await opts.store.writeTables(recordsByTable);

  return {
    formatVersion,
    frameCount,
    size: opts.bytes.length,
    records,
    tables: tableCounts,
  };
}

export interface OpenBackupWithPhraseOptions {
  store: BackupStore;
  bytes: Uint8Array;
  phrase: string;
  crypto: BackupCryptoBackend;
  codec: BackupValueCodec;
  params?: BackupKdfParams;
  onProgress?: BackupProgress;
}

export async function openFramedBackupWithPhrase(
  opts: OpenBackupWithPhraseOptions
): Promise<RestoreBackupReport> {
  const { salt } = readBackupHeader(opts.bytes);
  const key = await deriveBackupKey(
    normalizeBackupPhrase(opts.phrase),
    salt,
    opts.params ?? BACKUP_KDF_PARAMS
  );
  return restoreFramedBackup({
    store: opts.store,
    bytes: opts.bytes,
    key,
    crypto: opts.crypto,
    codec: opts.codec,
    onProgress: opts.onProgress,
  });
}

export function assertRestorableBackupTables(recordsByTable: Record<string, unknown[]>): void {
  const hasMeta = (recordsByTable.sqliteMeta?.length ?? 0) > 0;
  const hasRows = (recordsByTable.sqliteKv?.length ?? 0) > 0
    || (recordsByTable.sqliteMessages?.length ?? 0) > 0;
  if (!hasMeta && !hasRows) {
    throw new BackupFormatError(
      'Arsip .nyxbak ini dibuat oleh klien lama (tanpa penyimpanan SQLite) dan tidak bisa dipulihkan di versi ini'
    );
  }
}

export async function liveBackupStore(): Promise<BackupStore> {
  const sqlite = await import('./storage/sqliteMessages');

  return {
    readTables: async (tables = BACKUP_TABLE_ORDER, onProgress) => {
      const dump = await sqlite.readSqliteBackup();
      const out: Record<string, unknown[]> = {};
      for (let i = 0; i < tables.length; i++) {
        const table = tables[i]!;
        if (table === 'sqliteMeta') {
          out[table] = dump ? [{ key: 'dbKey', value: dump.key }] : [];
        } else if (table === 'sqliteKv') {
          out[table] = dump ? dump.kv : [];
        } else if (table === 'sqliteMessages') {
          out[table] = dump ? dump.messages : [];
        } else {
          out[table] = [];
        }
        onProgress?.(i + 1, tables.length);
      }
      return out;
    },

    writeTables: async (recordsByTable, onProgress) => {
      assertRestorableBackupTables(recordsByTable);
      const meta = (recordsByTable.sqliteMeta ?? []).find(
        (row): row is { key: string; value: Uint8Array } =>
          !!row && typeof row === 'object' && (row as { key?: unknown }).key === 'dbKey'
      );
      const hasSqliteRows = (recordsByTable.sqliteKv?.length ?? 0) > 0
        || (recordsByTable.sqliteMessages?.length ?? 0) > 0;

      if (hasSqliteRows && !meta) {
        throw new BackupFormatError('Backup berisi data SQLite tanpa kunci database');
      }
      if (meta) {
        const key = meta.value;
        if (!(key instanceof Uint8Array) || key.length !== 32) {
          throw new BackupFormatError('Kunci database SQLite di backup tidak sah');
        }
        const kvRows = (recordsByTable.sqliteKv ?? []) as Array<{ key: string; value: unknown }>;
        const messageRows = (recordsByTable.sqliteMessages ?? []) as Array<{ id: string; conversationId: string }>;
        await sqlite.restoreSqliteBackup(key, kvRows, messageRows);
      }

      onProgress?.(
        Object.keys(recordsByTable).length,
        Object.keys(recordsByTable).length,
      );
      if ((recordsByTable.sqliteMessages?.length ?? 0) > 0) {
        const { shadowVault } = await import('./shadowVaultDb');
        const repaired = await shadowVault.normalizeOrderIndex();
        if (repaired > 0) console.log(`[Backup] order index repaired for ${repaired} messages`);
      }
    },
  };
}

export function averageFrameBytes(report: { size: number; frameCount: number }): number {
  if (report.frameCount <= 0) return 0;
  return Math.round(report.size / report.frameCount);
}

const SIZE_UNITS = ['B', 'KB', 'MB', 'GB'] as const;

export function formatBackupSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) throw new BackupFormatError('Ukuran backup tidak sah');
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < SIZE_UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  const decimals = unit === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(decimals)} ${SIZE_UNITS[unit]}`;
}
