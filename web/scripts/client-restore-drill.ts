// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import sodium from 'libsodium-wrappers';

import {
  BACKUP_HEADER_BYTES,
  BACKUP_KDF_PARAMS,
  deriveBackupKey,
  libsodiumBackupCrypto,
  parseBackupArchive,
  readBackupHeader,
} from '../src/lib/backupFormat';
import { BACKUP_TABLE_ORDER, libsodiumBackupValueCodec } from '../src/lib/backupPayload';
import {
  assertRestorableBackupTables,
  createFramedBackup,
  normalizeBackupPhrase,
  openFramedBackupWithPhrase,
  type BackupStore,
} from '../src/lib/backupRestore';
import { initializeStorageSchema } from '../src/lib/storage/schema';
import { createSqliteKvStore, createSqliteMessageStore } from '../src/lib/storage/sqliteStores';
import type { KvStore, MessageRow, MessageStore, SqlDriver } from '../src/lib/storage/types';
import { createNodeSqliteDriver } from './lib/nodeSqliteDriver';

interface FixtureDevice {
  id: string;
  userId: string;
  pqPublicKeyB64: string;
  signingKeyV2B64: string;
  encryptedPrivateKeyB64: string;
}

interface FixtureConversation {
  id: string;
  isGroup: boolean;
  encryptedMetadata: string | null;
  createdAt: string;
}

interface FixtureMessage {
  id: string;
  conversationId: string;
  senderId: string | null;
  content: string | null;
  seq: number;
  type: string | null;
  createdAt: string;
}

interface Fixture {
  devices: FixtureDevice[];
  conversations: FixtureConversation[];
  messages: FixtureMessage[];
}

const BUCKET_MS = 15 * 60 * 1000;

const SQLITE_TABLES = ['sqliteMeta', 'sqliteKv', 'sqliteMessages'] as const;

let failures = 0;
const ok = (msg: string) => console.log(`  OK   ${msg}`);
const bad = (msg: string) => {
  failures += 1;
  console.log(`  FAILED ${msg}`);
};
const hdr = (msg: string) => console.log(`\n== ${msg} ==`);

function check(condition: boolean, pass: string, fail: string): boolean {
  if (condition) ok(pass);
  else bad(fail);
  return condition;
}

function canon(value: unknown): unknown {
  if (value instanceof Uint8Array) return { $b: Buffer.from(value).toString('base64') };
  if (value instanceof Date) return { $d: value.toISOString() };
  if (Array.isArray(value)) return value.map(canon);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canon((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

const stable = (value: unknown): string => JSON.stringify(canon(value));
const sortedRows = (rows: unknown[]): string[] => rows.map(stable).sort();

interface DrillDevice {
  driver: SqlDriver;
  kv: KvStore;
  messages: MessageStore;
}

async function openDevice(): Promise<DrillDevice> {
  const driver = createNodeSqliteDriver();
  await initializeStorageSchema(driver);
  return { driver, kv: createSqliteKvStore(driver), messages: createSqliteMessageStore(driver) };
}

const sealed = (plain: string) => `ENC1:${Buffer.from(plain, 'utf8').toString('base64')}`;
const b64 = (text: string) => Uint8Array.from(Buffer.from(text, 'base64'));

async function seedDevice(device: DrillDevice, fixture: Fixture): Promise<void> {
  const bucket = (iso: string) => Math.floor(Date.parse(iso) / BUCKET_MS) * BUCKET_MS;

  const messages: MessageRow[] = fixture.messages.map((message) => ({
    id: message.id,
    conversationId: message.conversationId,
    orderBucketMs: bucket(message.createdAt),
    seq: message.seq,
    type: message.type,
    status: 'sent',
    content: message.content ?? null,
    senderId: message.senderId === null ? null : sealed(message.senderId),
    createdAt: null,
    createdAtSealed: sealed(message.createdAt),
    reactions: sealed('[]'),
    receipt: sealed('"READ"'),
    autoDeleteSecs: sealed('0'),
  }));
  await device.messages.bulkPut(messages);

  for (const conversation of fixture.conversations) {
    await device.kv.put({
      key: `conversation:${conversation.id}`,
      value: {
        id: conversation.id,
        isGroup: sealed(String(conversation.isGroup)),
        participants: sealed('[]'),
        encryptedMetadata: conversation.encryptedMetadata,
        createdAt: sealed(conversation.createdAt),
      },
    });
  }

  for (const [index, drv] of fixture.devices.entries()) {
    await device.kv.put({
      key: `id:${drv.userId}`,
      value: { userId: drv.userId, key: drv.pqPublicKeyB64 },
    });
    await device.kv.put({
      key: `pk:${1000 + index}`,
      value: {
        keyId: 1000 + index,
        pqPublicKey: b64(drv.pqPublicKeyB64),
        encryptedPrivateKey: sealed(drv.encryptedPrivateKeyB64),
      },
    });
    await device.kv.put({
      key: `contacts:${drv.userId}`,
      value: {
        userId: drv.userId,
        data: sealed(JSON.stringify({ userId: drv.userId, lastSeenAt: Date.now() })),
        updatedAt: sealed(new Date().toISOString()),
      },
    });
  }

  await device.kv.put({ key: 'nyx_theme', value: 'dark' });
  await device.kv.put({ key: 'nyx_encrypted_keys', value: sealed('drill-keychain-blob') });
}

async function readDeviceTables(
  device: DrillDevice,
  dbKey: Uint8Array,
  tables: string[],
): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  const kvRows: Array<{ key: string; value: unknown }> = [];
  const messageRows: MessageRow[] = await device.messages.listAll();
  for (const key of await device.kv.keys()) {
    kvRows.push({ key, value: await device.kv.get(key) });
  }
  for (const table of tables) {
    if (table === 'sqliteMeta') out[table] = [{ key: 'dbKey', value: dbKey }];
    else if (table === 'sqliteKv') out[table] = kvRows;
    else if (table === 'sqliteMessages') out[table] = messageRows;
    else out[table] = [];
  }
  return out;
}

async function writeDeviceTables(
  device: DrillDevice,
  tables: Record<string, unknown[]>,
): Promise<Uint8Array> {
  assertRestorableBackupTables(tables);
  const meta = (tables.sqliteMeta ?? []).find(
    (row): row is { key: string; value: Uint8Array } =>
      !!row && typeof row === 'object' && (row as { key?: unknown }).key === 'dbKey',
  );
  const hasRows = (tables.sqliteKv?.length ?? 0) > 0 || (tables.sqliteMessages?.length ?? 0) > 0;
  if (hasRows && !meta) throw new Error('Backup contains SQLite data without a database key');
  if (!meta) throw new Error('Backup does not contain a SQLite database key');
  if (!(meta.value instanceof Uint8Array) || meta.value.length !== 32) {
    throw new Error('Invalid SQLite database key in the backup');
  }

  await device.kv.clear();
  for (const row of (tables.sqliteKv ?? []) as Array<{ key: string; value: unknown }>) {
    await device.kv.put(row);
  }
  await device.messages.clear();
  await device.messages.bulkPut((tables.sqliteMessages ?? []) as MessageRow[]);
  return meta.value;
}

async function countDevice(device: DrillDevice): Promise<{ kv: number; messages: number }> {
  return {
    kv: (await device.kv.keys()).length,
    messages: (await device.messages.listAll()).length,
  };
}

async function main(): Promise<void> {
  const fixturePath = process.argv[2];
  if (!fixturePath) {
    console.error('Pakai: tsx client-restore-drill.ts <fixture.json>');
    process.exit(1);
  }
  const dump = JSON.parse(readFileSync(fixturePath, 'utf8')) as Fixture;

  hdr('0. Dump fixture and archive table coverage');
  const fixtureOk = check(
    dump.messages.length > 0 && dump.conversations.length > 0,
    `fixture: ${dump.messages.length} messages, ${dump.conversations.length} conversations, ${dump.devices.length} devices`,
    'empty fixture (needs messages + conversations)',
  );
  if (!fixtureOk) {
    console.log('\n1 CHECK FAILED — see the FAILED lines above.');
    process.exit(1);
  }
  const missing = SQLITE_TABLES.filter((table) => !BACKUP_TABLE_ORDER.includes(table));
  check(
    missing.length === 0,
    `archive contains SQLite tables (${SQLITE_TABLES.join(', ')}) of ${BACKUP_TABLE_ORDER.length} tables`,
    `archive tables incomplete: missing ${missing.join(',')}`,
  );

  await sodium.ready;
  const crypto = libsodiumBackupCrypto(sodium);
  const codec = libsodiumBackupValueCodec(sodium);

  hdr('1. Source device (SQLite + production store)');
  const dbKey = crypto.randomBytes(32);
  const source = await openDevice();
  await seedDevice(source, dump);
  const sourceCounts = await countDevice(source);
  check(
    sourceCounts.messages === dump.messages.length,
    `${sourceCounts.messages} messages stored in SQLite`,
    `${sourceCounts.messages} messages stored, expected ${dump.messages.length}`,
  );
  check(sourceCounts.kv > 0, `${sourceCounts.kv} kvStore rows stored`, 'empty kvStore');
  const rows = await readDeviceTables(source, dbKey, BACKUP_TABLE_ORDER);
  const expectedCounts: Record<string, number> = Object.fromEntries(
    BACKUP_TABLE_ORDER.filter((table) => (rows[table]?.length ?? 0) > 0).map((table) => [
      table,
      rows[table]!.length,
    ]),
  );
  const expectedTotal = Object.values(expectedCounts).reduce((sum, n) => sum + n, 0);
  check(
    expectedTotal > 0,
    `source: ${expectedTotal} rows in ${Object.keys(expectedCounts).length} tables (the rest really is empty)`,
    'source has no rows to archive',
  );

  hdr('2. Ekspor .nyxbak (createFramedBackup)');
  const phrase = Array.from({ length: 12 }, () =>
    Buffer.from(crypto.randomBytes(24)).toString('base64url'),
  ).join('-');
  const salt = crypto.randomBytes(16);
  const exportKey = await deriveBackupKey(normalizeBackupPhrase(phrase), salt, BACKUP_KDF_PARAMS);
  const archive = await createFramedBackup({
    tables: BACKUP_TABLE_ORDER,
    store: {
      readTables: (tables, onProgress) => readDeviceTables(source, dbKey, tables ?? BACKUP_TABLE_ORDER).then((out) => {
        onProgress?.(BACKUP_TABLE_ORDER.length, BACKUP_TABLE_ORDER.length);
        return out;
      }),
      writeTables: async () => {
        throw new Error('read-only store');
      },
    },
    key: exportKey,
    salt,
    crypto,
    codec,
  });
  check(
    readBackupHeader(archive.bytes).formatVersion === 1,
    `header format v1 (${archive.size} byte, ${archive.frameCount} frame)`,
    'archive header is not v1',
  );
  check(
    archive.records === expectedTotal,
    `${archive.records} archived records = ${expectedTotal} source rows`,
    `${archive.records} archived records ≠ ${expectedTotal}`,
  );

  hdr('3. Restore archive (openFramedBackupWithPhrase)');
  const target = await openDevice();
  const store: BackupStore = {
    readTables: (tables, onProgress) =>
      readDeviceTables(target, dbKey, tables ?? BACKUP_TABLE_ORDER).then((out) => {
        onProgress?.(BACKUP_TABLE_ORDER.length, BACKUP_TABLE_ORDER.length);
        return out;
      }),
    writeTables: async (tables, onProgress) => {
      await writeDeviceTables(target, tables);
      onProgress?.(Object.keys(tables).length, Object.keys(tables).length);
    },
  };
  const framesSeen: number[] = [];
  const report = await openFramedBackupWithPhrase({
    store,
    bytes: archive.bytes,
    phrase,
    crypto,
    codec,
    onProgress: (done) => framesSeen.push(done),
  });
  check(
    report.frameCount === archive.frameCount && framesSeen.at(-1) === archive.frameCount,
    `progress per frame reached ${archive.frameCount}/${archive.frameCount}`,
    `progres ${framesSeen.at(-1) ?? 0}/${archive.frameCount} did not reach the end`,
  );
  check(
    report.records === expectedTotal,
    `restore report: ${report.records} records in ${Object.keys(report.tables).length} tables`,
    `restore report ${report.records} ≠ ${expectedTotal}`,
  );
  const countsMatch = Object.keys({ ...report.tables, ...expectedCounts }).every(
    (table) => (report.tables[table] ?? 0) === (expectedCounts[table] ?? 0),
  );
  check(
    countsMatch,
    `per-table counts match the source (${JSON.stringify(expectedCounts)})`,
    `per-table counts differ: ${JSON.stringify(report.tables)}`,
  );

  hdr('4. Restored contents match the source');
  const restored = await readDeviceTables(target, dbKey, BACKUP_TABLE_ORDER);
  for (const table of BACKUP_TABLE_ORDER) {
    const before = sortedRows(rows[table] ?? []);
    const after = sortedRows(restored[table] ?? []);
    check(
      stable(before) === stable(after),
      `${table}: ${after.length} identical rows (bytes, Date, ENC1 intact)`,
      `${table}: contents differ after restore`,
    );
  }
  const sealedValues = (tables: Record<string, unknown[]>): string[] =>
    Object.values(tables).flatMap((list) =>
      list.flatMap((row) => JSON.stringify(canon(row)).match(/ENC1:[A-Za-z0-9+/=_-]+/g) ?? []),
    );
  const sealedBefore = sealedValues(rows);
  const sealedAfter = new Set(sealedValues(restored));
  check(
    sealedBefore.length > 0 && sealedBefore.every((value) => sealedAfter.has(value)),
    `${sealedBefore.length} \`ENC1:\` values intact across all tables (not decrypted/resealed)`,
    `some \`ENC1:\` value changed or disappeared (${sealedBefore.filter((value) => !sealedAfter.has(value)).length})`,
  );

  hdr('5. Cross-check against the restored dump');
  const restoredMessages = (restored.sqliteMessages ?? []) as MessageRow[];
  const restoredKv = (restored.sqliteKv ?? []) as Array<{ key: string; value: unknown }>;
  const restoredMessageIds = new Set(restoredMessages.map((row) => row.id));
  const restoredConversationKeys = new Set(restoredKv.map((row) => row.key));
  check(
    dump.messages.every((message) => restoredMessageIds.has(message.id)),
    `all ${dump.messages.length} dump message ids are in the client`,
    'some dump message id is missing from the client',
  );
  check(
    dump.conversations.every((conversation) => restoredConversationKeys.has(`conversation:${conversation.id}`)),
    `all ${dump.conversations.length} dump conversation ids are in the client`,
    'some dump conversation id is missing from the client',
  );
  const contentMatch = dump.messages.every((message) =>
    restoredMessages.some((row) => row.id === message.id && row.content === message.content),
  );
  check(
    contentMatch,
    'message ciphertext in the client matches the dump column exactly',
    'message ciphertext differs from the dump',
  );

  hdr('6. Re-export from the replacement device');
  const reexport = await createFramedBackup({
    tables: BACKUP_TABLE_ORDER,
    store: {
      readTables: async (tables, onProgress) => {
        const out = await readDeviceTables(target, dbKey, tables ?? BACKUP_TABLE_ORDER);
        onProgress?.(BACKUP_TABLE_ORDER.length, BACKUP_TABLE_ORDER.length);
        return out;
      },
      writeTables: async () => {
        throw new Error('read-only store');
      },
    },
    key: exportKey,
    salt,
    crypto,
    codec,
  });
  const frameSequence = (bytes: Uint8Array): string[] =>
    parseBackupArchive(bytes, exportKey, crypto).frames.map(
      (frame) => `${frame.type}:${createHash('sha256').update(Buffer.from(frame.payload)).digest('base64')}`,
    );
  const firstSequence = frameSequence(archive.bytes);
  const secondSequence = frameSequence(reexport.bytes);
  check(
    reexport.size === archive.size && stable(firstSequence) === stable(secondSequence),
    `re-export: ${secondSequence.length} frames, order + payload identical (${reexport.size} bytes)`,
    `re-export differs: ${secondSequence.length} frames vs ${firstSequence.length}, size ${reexport.size} vs ${archive.size}`,
  );

  hdr('7. Negative controls (must be rejected, writing nothing)');
  const negWrongPhrase = await openDevice();
  let wrongPhraseRejected = false;
  try {
    await openFramedBackupWithPhrase({
      store: {
        readTables: async () => ({}),
        writeTables: async (tables) => {
          await writeDeviceTables(negWrongPhrase, tables);
        },
      },
      bytes: archive.bytes,
      phrase: `${phrase}-wrong`,
      crypto,
      codec,
    });
  } catch {
    wrongPhraseRejected = true;
  }
  const negAfterPhrase = await countDevice(negWrongPhrase);
  check(wrongPhraseRejected, 'wrong phrase → restore rejected', 'wrong phrase ACCEPTED (authentication bug)');
  check(
    negAfterPhrase.kv === 0 && negAfterPhrase.messages === 0,
    'wrong phrase → 0 rows written',
    `wrong phrase wrote ${negAfterPhrase.kv} kv rows + ${negAfterPhrase.messages} messages`,
  );

  const negTampered = await openDevice();
  const tampered = archive.bytes.slice();
  tampered[BACKUP_HEADER_BYTES + 24 + 4] = ((tampered[BACKUP_HEADER_BYTES + 24 + 4] ?? 0) ^ 0xff) & 0xff;
  let tamperRejected = false;
  try {
    await openFramedBackupWithPhrase({
      store: {
        readTables: async () => ({}),
        writeTables: async (tables) => {
          await writeDeviceTables(negTampered, tables);
        },
      },
      bytes: tampered,
      phrase,
      crypto,
      codec,
    });
  } catch {
    tamperRejected = true;
  }
  const negAfterTamper = await countDevice(negTampered);
  check(tamperRejected, 'archive corrupted by 1 byte → restore rejected', 'corrupted archive ACCEPTED');
  check(
    negAfterTamper.kv === 0 && negAfterTamper.messages === 0,
    'corrupted archive → 0 rows written',
    `corrupted archive wrote ${negAfterTamper.kv} kv rows + ${negAfterTamper.messages} messages`,
  );

  await Promise.all([source.driver.close(), target.driver.close(), negWrongPhrase.driver.close(), negTampered.driver.close()]);

  console.log('\n------------------------------------------------------------------');
  if (failures === 0) {
    console.log('ALL PASSED — client fully recovered from .nyxbak against the restored dump.');
    process.exit(0);
  }
  console.log(`${failures} CHECKS FAILED — see the FAILED lines above.`);
  process.exit(1);
}

main().catch((error) => {
  console.error('FAILED drill stopped:', error);
  process.exit(1);
});
