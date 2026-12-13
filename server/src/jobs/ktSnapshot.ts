// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
/**
 * Uploads verified KT archives to R2 (30-day retention). Credentials stay in the
 * server process; an archive on the same VPS is not a backup. The job never
 * throws (a cron must not die on one failed upload) and reports `disabled`
 * without KT_SNAPSHOT_DIR instead of failing silently.
 */
import cron from 'node-cron';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { env } from '../config.js';
import { deleteR2Files, listR2Objects, putR2Object } from '../utils/r2.js';
import { runWithJobLock } from '../utils/jobLock.js';
import {
  incCounter,
  setGauge,
  KT_SNAPSHOT_UPLOAD,
  KT_SNAPSHOT_DELETED,
  KT_SNAPSHOT_REMOTE_LATEST,
} from '../utils/metrics.js';

export const KT_SNAPSHOT_PREFIX = 'kt-snapshots/';
export const KT_SNAPSHOT_KEEP_DAYS = 30;
export const KT_SNAPSHOT_FILE_PATTERN = /^kt-snapshot-\d{8}T\d{6}Z\.tar\.gz$/;

export interface KtSnapshotManifest {
  file: string;
  createdAt: string;
  treeSize: number;
  root: string;
  bytes: number;
}

export type KtSnapshotSkip = 'disabled' | 'no-manifest' | 'manifest-invalid' | 'already-uploaded';

export interface KtSnapshotOutcome {
  uploaded: string | null;
  skipped?: KtSnapshotSkip;
  deleted: number;
  errors: string[];
}

export interface KtSnapshotRemoteObject {
  key: string;
  lastModified?: Date;
}

export interface KtSnapshotDeps {
  dir?: string;
  readTextFile?: (path: string) => Promise<string>;
  readBinaryFile?: (path: string) => Promise<Uint8Array>;
  putObject?: (key: string, body: Uint8Array) => Promise<void>;
  listObjects?: (prefix: string) => Promise<KtSnapshotRemoteObject[]>;
  deleteObjects?: (keys: string[]) => Promise<void>;
  now?: () => Date;
  keepDays?: number;
  log?: (message: string, detail?: Record<string, unknown>) => void;
}

export function parseKtSnapshotManifest(value: string): KtSnapshotManifest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const manifest = parsed as Partial<KtSnapshotManifest>;
  if (typeof manifest.file !== 'string' || !KT_SNAPSHOT_FILE_PATTERN.test(manifest.file)) return null;
  if (typeof manifest.treeSize !== 'number' || !Number.isInteger(manifest.treeSize) || manifest.treeSize <= 0) return null;
  if (typeof manifest.root !== 'string' || !/^[0-9a-f]{64}$/.test(manifest.root)) return null;
  return {
    file: manifest.file,
    createdAt: typeof manifest.createdAt === 'string' ? manifest.createdAt : '',
    treeSize: manifest.treeSize,
    root: manifest.root,
    bytes: typeof manifest.bytes === 'number' ? manifest.bytes : 0,
  };
}

export function expiredKtSnapshotKeys(
  objects: KtSnapshotRemoteObject[],
  now: Date,
  keepDays: number = KT_SNAPSHOT_KEEP_DAYS
): string[] {
  const cutoff = now.getTime() - keepDays * 24 * 60 * 60 * 1000;
  const expired: string[] = [];
  for (const object of objects) {
    const stamp = object.lastModified?.getTime() ?? timestampFromKey(object.key);
    if (stamp === null) continue; // tidak diketahui → jangan dihapus
    if (stamp < cutoff) expired.push(object.key);
  }
  return expired;
}

export function newestKtSnapshotRemoteSeconds(objects: KtSnapshotRemoteObject[]): number | null {
  let newest = 0;
  for (const object of objects) {
    const stamp = object.lastModified?.getTime() ?? timestampFromKey(object.key);
    if (stamp === null || !Number.isFinite(stamp)) continue;
    if (stamp > newest) newest = stamp;
  }
  return newest > 0 ? Math.floor(newest / 1000) : null;
}

function timestampFromKey(key: string): number | null {
  const match = /kt-snapshot-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/.exec(key);
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const stamp = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second)
  );
  return Number.isFinite(stamp) ? stamp : null;
}

export async function uploadLatestKtSnapshot(deps: KtSnapshotDeps = {}): Promise<KtSnapshotOutcome> {
  const dir = deps.dir ?? process.env.KT_SNAPSHOT_DIR ?? '';
  const now = deps.now ?? (() => new Date());
  const keepDays = deps.keepDays ?? KT_SNAPSHOT_KEEP_DAYS;
  const log = deps.log ?? (() => {});
  const outcome: KtSnapshotOutcome = { uploaded: null, deleted: 0, errors: [] };

  const readTextFile = deps.readTextFile ?? (async (path: string) => await readFile(path, 'utf8'));
  const readBinaryFile = deps.readBinaryFile ?? (async (path: string) => new Uint8Array(await readFile(path)));
  const listObjects = deps.listObjects ?? listR2Objects;
  const deleteObjects = deps.deleteObjects ?? deleteR2Files;
  const putObject =
    deps.putObject ?? (async (key: string, body: Uint8Array) => await putR2Object(key, body, 'application/gzip'));

  if (!dir) {
    outcome.skipped = 'disabled';
    log('[KtSnapshot] dilewati: KT_SNAPSHOT_DIR tidak diatur (snapshot log KT tidak diunggah)');
    return outcome;
  }

  try {
    const manifest = parseKtSnapshotManifest(await readTextFile(join(dir, 'latest.json')));
    if (!manifest) {
      outcome.skipped = 'manifest-invalid';
      log('[KtSnapshot] dilewati: latest.json tidak ada/tidak sah', { dir });
      return outcome;
    }

    const key = `${KT_SNAPSHOT_PREFIX}${manifest.file}`;
    let remote: KtSnapshotRemoteObject[] = [];
    try {
      remote = await listObjects(KT_SNAPSHOT_PREFIX);
    } catch (error) {
      outcome.errors.push(`list: ${(error as Error).message}`);
      log('[KtSnapshot] daftar objek gagal dibaca', { reason: (error as Error).message });
    }

    if (remote.some((object) => object.key === key)) {
      outcome.skipped = 'already-uploaded';
      incCounter(KT_SNAPSHOT_UPLOAD, { result: 'skipped' });
    } else {
      const body = await readBinaryFile(join(dir, manifest.file));
      await putObject(key, body);
      outcome.uploaded = key;
      incCounter(KT_SNAPSHOT_UPLOAD, { result: 'ok' });
      log('[KtSnapshot] arsip diunggah', { key, treeSize: manifest.treeSize, bytes: body.byteLength });
      // Objek baru harus ikut dipertimbangkan retensi berikutnya.
      remote = [...remote, { key, lastModified: now() }];
    }

    const newestRemote = newestKtSnapshotRemoteSeconds(remote);
    if (newestRemote !== null) setGauge(KT_SNAPSHOT_REMOTE_LATEST, newestRemote);

    if (remote.length > 0) {
      const expired = expiredKtSnapshotKeys(remote, now(), keepDays);
      if (expired.length > 0) {
        await deleteObjects(expired);
        outcome.deleted = expired.length;
        incCounter(KT_SNAPSHOT_DELETED, { result: 'ok' }, expired.length);
        log('[KtSnapshot] arsip lama dihapus dari R2', { count: expired.length });
      }
    }
    return outcome;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    outcome.errors.push(message);
    incCounter(KT_SNAPSHOT_UPLOAD, { result: 'error' });
    log('[KtSnapshot] unggahan gagal', { reason: message });
    return outcome;
  }
}

export const startKtSnapshotUploader = () => {
  const dir = process.env.KT_SNAPSHOT_DIR ?? '';
  if (!dir) {
    console.warn('⚠️  KT_SNAPSHOT_DIR tidak diatur — snapshot log KT tidak akan diunggah ke R2.');
    return;
  }
  console.log('🔐 KT Snapshot Uploader scheduled (Daily at 03:30)...');
  cron.schedule('30 3 * * *', () => runWithJobLock('kt-snapshot', 3600, async () => {
    await uploadLatestKtSnapshot({ dir });
  }));
};

export const ktSnapshotConfigured = (): boolean => Boolean(process.env.KT_SNAPSHOT_DIR ?? '') && Boolean(env.r2BucketName);
