/**
 * [docs/43 §43.11.6 B3] Penyimpanan pesan SQLite OPFS.
 *
 * Satu-satunya backend pesan sejak B3: `shadowVaultDb` dan pembaca chat memakai
 * modul ini, tanpa hidrasi maupun fallback. Kegagalan membuka worker/kunci
 * dilempar ke pemanggil — aplikasi lebih baik gagal terlihat daripada diam-diam
 * menulis ke backend lain (atau ke `:memory:`).
 */
import type { DecryptedMessageRecord } from './types';
import { isExpiredMessageRow } from '../localAtRest';
import { orderBucketOf } from '../localOrderBucket';
import { pickOlderPage, resolveOrderInstants } from '../localOrderKey';
import type { MessageRow, MessageStore, KvStore, KeyStore } from './types';
import { getSqliteMessagesKey, persistSqliteMessagesKey } from './dbKey';
import { createKeyStore } from './keyStore';
import { initializeStorageSchema } from './schema';
import { SqliteWorkerClient } from './sqliteClient';
import { createSqliteKvStore, createSqliteMessageStore } from './sqliteStores';
import { broadcastMessagesChanged } from '../dbBroadcast';
import {
  STORAGE_PRUNE_BATCH,
  isStorageFullError,
  selectOldestMessages,
} from './storageFull';

const DB_NAME = '/nyx-messages.sqlite3';
/** Database sementara yang ditulis penuh sebelum database lama disentuh. */
const RESTORE_DB_NAME = '/nyx-messages.restore.sqlite3';
/** Salinan database lama untuk rollback bila swap gagal. */
const PREVIOUS_DB_NAME = '/nyx-messages.previous.sqlite3';
const MAX_PRUNE_ATTEMPTS = 4;
const READ_AHEAD = 32;

let client: SqliteWorkerClient | null = null;
let store: MessageStore | null = null;
let kv: KvStore | null = null;
let opening: Promise<MessageStore> | null = null;

/**
 * [docs/43 §43.11.6 B3] Keychain bertipe memakai klien & database yang SAMA
 * dengan pesan (satu worker, satu WAL). `KeyStore` hanya menyimpan byte; segel
 * `ENC1:` tetap tanggung jawab pemanggil.
 */
export async function openSqliteKeyStore(): Promise<KeyStore> {
  return createKeyStore(await openSqliteKvStore());
}

/** Permukaan nilai untuk tabel non-pesan (contacts, KT) di database yang sama. */
export async function openSqliteKvStore(): Promise<KvStore> {
  await openStore();
  if (!kv) throw new Error('Tabel kvStore SQLite tidak tersedia');
  return kv;
}

/** [docs/43 §43.11.6 B3] Isi SQLite yang ikut `.nyxbak`. */
export interface SqliteBackupDump {
  /** Kunci DB saat dump; disimpan di frame `sqliteMeta` yang terenkripsi arsip. */
  key: Uint8Array;
  kv: Array<{ key: string; value: unknown }>;
  messages: MessageRow[];
}

/**
 * Baca seluruh database SQLite untuk backup. Error dilempar — backup yang
 * diam-diam kehilangan tabel bukan pilihan.
 */
export async function readSqliteBackup(): Promise<SqliteBackupDump> {
  const active = await openStore();
  if (!kv) throw new Error('Tabel kvStore SQLite tidak tersedia');

  const key = await getSqliteMessagesKey();
  const kvRows: Array<{ key: string; value: unknown }> = [];
  for (const name of await kv.keys()) {
    kvRows.push({ key: name, value: await kv.get(name) });
  }
  return { key, kv: kvRows, messages: await active.listAll() };
}

async function opfsRoot(): Promise<FileSystemDirectoryHandle> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
    throw new Error('OPFS tidak tersedia untuk restore SQLite');
  }
  return navigator.storage.getDirectory();
}

function opfsName(name: string): string {
  return name.replace(/^\//, '');
}

async function deleteSqliteOpfsDatabase(name = DB_NAME): Promise<void> {
  const root = await opfsRoot();
  const base = opfsName(name);
  for (const entry of [base, `${base}-journal`, `${base}-wal`, `${base}-shm`]) {
    try {
      await root.removeEntry(entry);
    } catch (error) {
      if ((error as { name?: string }).name !== 'NotFoundError') throw error;
    }
  }
}

async function opfsFileExists(name: string): Promise<boolean> {
  const root = await opfsRoot();
  try {
    await root.getFileHandle(opfsName(name));
    return true;
  } catch (error) {
    if ((error as { name?: string }).name === 'NotFoundError') return false;
    throw error;
  }
}

async function copySqliteOpfsDatabase(from: string, to: string): Promise<void> {
  const root = await opfsRoot();
  const source = await root.getFileHandle(opfsName(from));
  const target = await root.getFileHandle(opfsName(to), { create: true });
  const bytes = await (await source.getFile()).arrayBuffer();
  const writable = await target.createWritable();
  try {
    await writable.write(bytes);
  } finally {
    await writable.close();
  }
}

/**
 * Tulis dump backup ke database SQLite **baru** memakai kunci dari arsip.
 *
 * [AUDIT restore data loss] Database lama TIDAK dihapus sebelum database baru
 * selesai ditulis dan diverifikasi. Urutannya: tulis ke DB sementara → verifikasi
 * jumlah baris → cadangkan DB lama → swap → persist kunci. Kegagalan sebelum
 * swap tidak menyentuh DB lama; kegagalan saat swap mengembalikan cadangan.
 *
 * Restore berjalan sebelum vault terbuka, jadi kunci tidak bisa diturunkan dari
 * masterSeed. Kunci dari `sqliteMeta` hanya bisa dibaca setelah arsip lolos AEAD
 * phrase — tidak ada jalur plaintext tambahan.
 */
export async function restoreSqliteBackup(
  key: Uint8Array,
  kvRows: Array<{ key: string; value: unknown }>,
  messageRows: MessageRow[],
): Promise<void> {
  if (typeof Worker === 'undefined') {
    throw new Error('Worker SQLite tidak tersedia; restore SQLite tidak bisa dijalankan');
  }
  if (!(key instanceof Uint8Array) || key.length !== 32) {
    throw new Error('Kunci database SQLite di backup tidak sah');
  }
  for (const item of kvRows) {
    if (!item || typeof item.key !== 'string') {
      throw new Error('Baris sqliteKv di backup tidak sah');
    }
  }
  for (const row of messageRows) {
    if (!row || typeof row.id !== 'string' || typeof row.conversationId !== 'string') {
      throw new Error('Baris sqliteMessages di backup tidak sah');
    }
  }

  await closeSqliteMessages();
  let active: SqliteWorkerClient | null = null;
  let oldBackedUp = false;
  let swapStarted = false;
  // Setelah kunci baru tersimpan, database baru adalah keadaan yang benar.
  // Kegagalan membersihkan file sementara TIDAK boleh memicu rollback ke DB
  // lama, karena kunci yang tersimpan sudah kunci baru (SQLITE_NOTADB).
  let committed = false;

  try {
    // 1. Tulis + verifikasi DB sementara. Kegagalan di sini tidak menyentuh DB lama.
    await deleteSqliteOpfsDatabase(RESTORE_DB_NAME);
    active = await SqliteWorkerClient.open({ key: key.slice(), dbName: RESTORE_DB_NAME });
    await initializeStorageSchema(active);
    const nextKv = createSqliteKvStore(active);
    const nextStore = createSqliteMessageStore(active);
    await nextKv.clear();
    for (const item of kvRows) await nextKv.put(item);
    await nextStore.clear();
    await nextStore.bulkPut(messageRows);

    const [{ n: writtenKv } = { n: 0 }] = await active.all<{ n: number }>('SELECT COUNT(*) AS n FROM kvStore');
    const [{ n: writtenMessages } = { n: 0 }] = await active.all<{ n: number }>('SELECT COUNT(*) AS n FROM messages');
    if (Number(writtenKv) !== kvRows.length || Number(writtenMessages) !== messageRows.length) {
      throw new Error('Verifikasi restore SQLite gagal: jumlah baris tidak cocok');
    }
    await active.close();
    active = null;

    // 2. Cadangkan DB lama (bila ada), lalu swap. Persist kunci paling akhir:
    //    selama kunci lama masih tersimpan, kegagalan swap bisa di-rollback.
    if (await opfsFileExists(DB_NAME)) {
      await deleteSqliteOpfsDatabase(PREVIOUS_DB_NAME);
      await copySqliteOpfsDatabase(DB_NAME, PREVIOUS_DB_NAME);
      oldBackedUp = true;
    }
    swapStarted = true;
    await deleteSqliteOpfsDatabase(DB_NAME);
    await copySqliteOpfsDatabase(RESTORE_DB_NAME, DB_NAME);
    await persistSqliteMessagesKey(key);
    committed = true;

    // Cleanup setelah commit bersifat best-effort: file sementara yang tersisa
    // tidak lebih berbahaya daripada rollback DB dengan kunci yang salah.
    await deleteSqliteOpfsDatabase(RESTORE_DB_NAME).catch((cleanupError) => {
      console.warn('[storage] gagal menghapus database sementara setelah restore', cleanupError);
    });
    await deleteSqliteOpfsDatabase(PREVIOUS_DB_NAME).catch((cleanupError) => {
      console.warn('[storage] gagal menghapus cadangan database setelah restore', cleanupError);
    });
  } catch (error) {
    try {
      await active?.close();
    } catch {
      // Error asli tetap dilaporkan.
    }
    let rollbackFailed = false;
    if (swapStarted && !committed) {
      try {
        await deleteSqliteOpfsDatabase(DB_NAME);
        if (oldBackedUp) await copySqliteOpfsDatabase(PREVIOUS_DB_NAME, DB_NAME);
      } catch (rollbackError) {
        rollbackFailed = true;
        console.error('[storage] gagal mengembalikan database lama setelah restore gagal', rollbackError);
      }
    }
    await deleteSqliteOpfsDatabase(RESTORE_DB_NAME).catch(() => {});
    // Simpan cadangan bila rollback gagal — itu satu-satunya salinan DB lama.
    if (!rollbackFailed) {
      await deleteSqliteOpfsDatabase(PREVIOUS_DB_NAME).catch(() => {});
    }
    client = null;
    store = null;
    kv = null;
    opening = null;
    throw error;
  }

  // 3. Reload berikutnya membuka DB hasil swap dengan kunci dari arsip.
  client = null;
  store = null;
  kv = null;
  opening = null;
}

function toMessageRow(row: DecryptedMessageRecord): MessageRow {
  const bucket = typeof row.orderBucketMs === 'number' && Number.isFinite(row.orderBucketMs)
    ? row.orderBucketMs
    : orderBucketOf(row.createdAt ?? null);
  return { ...row, orderBucketMs: bucket };
}

function asRecord(row: MessageRow): DecryptedMessageRecord {
  return row as unknown as DecryptedMessageRecord;
}

async function openStore(): Promise<MessageStore> {
  if (store) return store;
  if (opening) return opening;

  opening = (async () => {
    try {
      const key = await getSqliteMessagesKey();
      client = await SqliteWorkerClient.open({ key, dbName: DB_NAME });
      await initializeStorageSchema(client);
      kv = createSqliteKvStore(client);
      store = createSqliteMessageStore(client);
      return store;
    } catch (error) {
      try {
        await client?.close();
      } catch {
        // Worker mungkin sudah mati; error asli tetap dilaporkan.
      }
      client = null;
      store = null;
      kv = null;
      throw error;
    } finally {
      opening = null;
    }
  })();

  return opening;
}

async function withStore(operation: (next: MessageStore) => Promise<void>): Promise<void> {
  await operation(await openStore());
}

async function writeRowsWithPrune(
  next: MessageStore,
  rows: MessageRow[],
): Promise<MessageRow[]> {
  const pruned: MessageRow[] = [];
  let lastError: unknown;

  for (let attempt = 0; attempt < MAX_PRUNE_ATTEMPTS; attempt += 1) {
    try {
      await next.bulkPut(rows);
      return pruned;
    } catch (error) {
      if (!isStorageFullError(error)) throw error;
      lastError = error;

      const candidates = selectOldestMessages(await next.listAll(), STORAGE_PRUNE_BATCH);
      if (candidates.length === 0) throw error;
      for (const row of candidates) await next.delete(row.id);
      pruned.push(...candidates);
    }
  }

  throw lastError;
}

export async function mirrorMessageRows(rows: DecryptedMessageRecord[]): Promise<void> {
  if (rows.length === 0) return;

  const next = await openStore();
  const pruned = await writeRowsWithPrune(next, rows.map(toMessageRow));

  // [docs/43 §43.11.3] Tab lain membaca database OPFS yang sama; beri tahu
  // setelah tulisan benar-benar mendarat, bukan saat ia gagal.
  const touched = new Set<string>();
  for (const row of rows) touched.add(row.conversationId);
  for (const row of pruned) touched.add(row.conversationId);
  for (const conversationId of touched) {
    broadcastMessagesChanged(conversationId);
  }

  if (pruned.length > 0) {
    // [docs/43 §43.10.2] Auto-prune tanpa pemberitahuan = kehilangan data yang
    // terlihat seperti bug. App mendengarkan event ini dan menampilkan toast.
    console.warn(`[storage] storage penuh: ${pruned.length} pesan lama dihapus`);
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(
        new CustomEvent('nyx:storage-pruned', { detail: { count: pruned.length } }),
      );
    }
  }
}

export async function mirrorDeleteMessage(id: string): Promise<void> {
  // Hapus per id tidak membawa conversationId; `null` = cakupan tidak diketahui
  // sehingga penerima menyegarkan percakapan yang sedang terbuka.
  await withStore((next) => next.delete(id));
  broadcastMessagesChanged(null);
}

export async function mirrorDeleteMessages(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await withStore(async (next) => {
    for (const id of ids) await next.delete(id);
  });
  broadcastMessagesChanged(null);
}

export async function mirrorDeleteConversation(conversationId: string): Promise<void> {
  await withStore((next) => next.deleteByConversation(conversationId));
  broadcastMessagesChanged(conversationId);
}

export async function mirrorClearMessages(): Promise<void> {
  await withStore((next) => next.clear());
  broadcastMessagesChanged(null);
}

export async function readSqliteMessages(
  conversationId: string,
  limit: number,
  beforeDate?: string,
): Promise<DecryptedMessageRecord[]> {
  const next = await openStore();
  {
    const parsedBefore = beforeDate ? Date.parse(beforeDate) : Number.NaN;
    const beforeMs = Number.isFinite(parsedBefore) ? parsedBefore : null;
    const beforeBucket = beforeMs !== null ? orderBucketOf(beforeMs) : null;
    // Halaman pertama cukup `limit + READ_AHEAD`. Untuk kursor, ambil SELURUH
    // baris ≤ bucket kursor: `LIMIT` di dalam bucket batas bisa membuang baris
    // tertua dan membuat "muat pesan lama" berhenti sebelum riwayat habis.
    const rows = beforeMs === null
      ? await next.listByConversation(conversationId, { limit: limit + READ_AHEAD })
      : await next.listByConversation(conversationId, {
        beforeOrderBucketMs: beforeBucket ?? undefined,
      });

    const now = Date.now();
    const alive: MessageRow[] = [];
    for (const row of rows) {
      const expiry = row as {
        expiresAt?: string | number | null;
        autoDelete?: boolean | string | null;
      };
      if (!(await isExpiredMessageRow(expiry, now))) alive.push(row);
    }

    const records = alive.map(asRecord);
    const instants = await resolveOrderInstants(records);
    return pickOlderPage(records, instants, limit, beforeMs).page;
  }
}

export async function readSqliteMessage(
  id: string,
): Promise<{ available: boolean; row?: DecryptedMessageRecord }> {
  const row = await (await openStore()).get(id);
  return row ? { available: true, row: asRecord(row) } : { available: true };
}

export async function readAllSqliteMessages(): Promise<DecryptedMessageRecord[]> {
  return (await (await openStore()).listAll()).map(asRecord);
}

async function aliveRecords(rows: MessageRow[]): Promise<DecryptedMessageRecord[]> {
  const now = Date.now();
  const alive: MessageRow[] = [];
  for (const row of rows) {
    const expiry = row as {
      expiresAt?: string | number | null;
      autoDelete?: boolean | string | null;
    };
    if (!(await isExpiredMessageRow(expiry, now))) alive.push(row);
  }
  return alive.map(asRecord);
}

export async function readSqliteConversationRows(
  conversationId: string,
): Promise<DecryptedMessageRecord[]> {
  return aliveRecords(await (await openStore()).listByConversation(conversationId));
}

export async function readSqliteMessagesByIds(
  ids: string[],
): Promise<DecryptedMessageRecord[]> {
  return aliveRecords(await (await openStore()).getMany(ids));
}

export async function resetSqliteMessages(): Promise<void> {
  await (await openStore()).clear();
}

export async function closeSqliteMessages(): Promise<void> {
  const pending = opening;
  if (pending) {
    try {
      await pending;
    } catch {
      // Error open sudah dicatat di openStore.
    }
  }

  const active = client;
  client = null;
  store = null;
  kv = null;
  opening = null;
  if (!active) return;
  try {
    await active.close();
  } catch {
    // Worker sudah berhenti; tidak ada state yang perlu diselamatkan.
  }
}
