// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [AUDIT media purge] Ledger objek R2.
 *
 * Yang dijaga: kepemilikan disimpan sebagai tag ter-seal (bukan userId), hapus
 * akun menghapus SEMUA objek (batch ≤1000), urutan objek-sebelum-ledger, dan
 * kegagalan R2 TIDAK menghapus baris ledger (supaya bisa di-retry).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DELETE_OBJECT_BATCH,
  deleteObjectsAndForget,
  purgeUserObjects,
  registerTransientObject,
  registerUploadedObject,
  TRANSIENT_OBJECT_OWNER_TAG,
  type UploadLedgerDb,
} from '../src/utils/uploadsLedger.js';
import { routingIdentity } from '../src/utils/routingIdentity.js';

interface Row { ownerTag: string; objectKey: string; folder: string; deleteAt?: Date | null }

function makeDb(rows: Row[]) {
  const created: Row[] = [];
  const deleted: Array<Record<string, unknown>> = [];
  const order: string[] = [];
  const db: UploadLedgerDb = {
    uploadedObject: {
      async create({ data }) {
        created.push(data);
        rows.push(data);
        return data;
      },
      async findMany({ where }) {
        const wanted = new Set(where.ownerTag.in);
        return rows.filter((row) => wanted.has(row.ownerTag)).map((row) => ({ objectKey: row.objectKey }));
      },
      async deleteMany({ where }) {
        deleted.push(where);
        order.push('ledger');
        const byOwner = (where as { ownerTag?: { in: string[] } }).ownerTag;
        const byKey = (where as { objectKey?: { in: string[] } }).objectKey;
        if (!byOwner && !byKey) return { count: 0 };
        const ownerSet = new Set(byOwner?.in ?? []);
        const keySet = new Set(byKey?.in ?? []);
        const before = rows.length;
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          const row = rows[i]!;
          if (ownerSet.has(row.ownerTag) || keySet.has(row.objectKey)) rows.splice(i, 1);
        }
        return { count: before - rows.length };
      },
    },
  };
  return { db, created, deleted, order };
}

test('registerUploadedObject menyimpan tag ter-seal, bukan userId', async () => {
  const { db, created } = makeDb([]);
  await registerUploadedObject(db, {
    ownerId: 'u-han',
    objectKey: 'attachments/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    folder: 'attachments',
  });

  assert.equal(created.length, 1);
  assert.notEqual(created[0]!.ownerTag, 'u-han', 'dump DB tidak boleh memuat userId');
  assert.equal(created[0]!.ownerTag, await routingIdentity('u-han'), 'deterministik agar lookup tetap satu nilai');
});

test('registerUploadedObject menyimpan deleteAt untuk objek yang kedaluwarsa', async () => {
  const { db, created } = makeDb([]);
  const deleteAt = new Date('2026-12-13T00:00:00.000Z');
  await registerUploadedObject(db, {
    ownerId: 'u-han',
    objectKey: 'attachments/expiring',
    folder: 'attachments',
    deleteAt,
  });

  assert.equal(created[0]!.deleteAt, deleteAt);
});

test('registerTransientObject memakai tag burner tanpa userId dan menyimpan expiry', async () => {
  const { db, created } = makeDb([]);
  const deleteAt = new Date('2026-12-13T00:00:00.000Z');
  await registerTransientObject(db, {
    objectKey: 'burner/transient',
    folder: 'burner',
    deleteAt,
  });

  assert.equal(created[0]!.ownerTag, TRANSIENT_OBJECT_OWNER_TAG);
  assert.equal(created[0]!.deleteAt, deleteAt);
  assert.doesNotMatch(created[0]!.ownerTag, /^ENC2:/, 'bukan tag akun');
});

test('purgeUserObjects menghapus objek dalam batch ≤1000 lalu baris ledger', async () => {
  const ownerTag = await routingIdentity('u-han');
  const rows: Row[] = Array.from({ length: DELETE_OBJECT_BATCH + 1 }, (_, i) => ({
    ownerTag,
    objectKey: `attachments/00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    folder: 'attachments',
  }));
  rows.push({ ownerTag: await routingIdentity('u-other'), objectKey: 'attachments/foreign', folder: 'attachments' });
  const { db, order } = makeDb(rows);
  const batches: string[][] = [];
  const callOrder: string[] = [];

  const count = await purgeUserObjects(db, 'u-han', async (keys) => {
    batches.push(keys);
    callOrder.push('objects');
  });

  assert.equal(count, DELETE_OBJECT_BATCH + 1);
  assert.deepEqual(batches.map((b) => b.length), [DELETE_OBJECT_BATCH, 1], 'batch S3/R2 dibatasi 1000');
  assert.ok(!batches.flat().includes('attachments/foreign'), 'objek user lain tidak ikut');
  assert.deepEqual(callOrder, ['objects', 'objects']);
  assert.equal(rows.length, 1, 'hanya baris user lain yang tersisa');
});

test('purgeUserObjects menangkap baris yang disisipkan setelah fetch (tanpa blob yatim)', async () => {
  const ownerTag = await routingIdentity('u-han');
  const rows: Row[] = [{ ownerTag, objectKey: 'attachments/old', folder: 'attachments' }];
  const { db } = makeDb(rows);
  const objectBatches: string[][] = [];
  let injected = false;
  const originalDeleteMany = db.uploadedObject.deleteMany;
  db.uploadedObject.deleteMany = async (args) => {
    const result = await originalDeleteMany(args);
    if (!injected) {
      injected = true;
      rows.push({ ownerTag, objectKey: 'attachments/late', folder: 'attachments' });
    }
    return result;
  };

  const count = await purgeUserObjects(db, 'u-han', async (keys) => {
    objectBatches.push(keys);
  });

  assert.equal(count, 2, 'baris yang muncul di tengah purge tetap ikut dihitung');
  assert.deepEqual(objectBatches, [['attachments/old'], ['attachments/late']]);
  assert.equal(rows.length, 0, 'tidak ada baris ledger yang tertinggal setelah baris barunya dihapus');
});

test('kegagalan R2 tidak menghapus baris ledger (retry masih menemukan objek)', async () => {
  const ownerTag = await routingIdentity('u-han');
  const rows: Row[] = [{ ownerTag, objectKey: 'attachments/a', folder: 'attachments' }];
  const { db } = makeDb(rows);

  await assert.rejects(
    purgeUserObjects(db, 'u-han', async () => { throw new Error('R2 down'); }),
    /R2 down/
  );
  assert.equal(rows.length, 1, 'baris ledger dipertahankan untuk percobaan berikutnya');
});

test('deleteObjectsAndForget: unik, bentuk key divalidasi, ledger ikut dibersihkan', async () => {
  const ownerTag = await routingIdentity('u-han');
  const rows: Row[] = [
    { ownerTag, objectKey: 'attachments/a', folder: 'attachments' },
    { ownerTag, objectKey: 'attachments/b', folder: 'attachments' },
  ];
  const { db, order } = makeDb(rows);
  const batches: string[][] = [];

  await deleteObjectsAndForget(
    db,
    ['attachments/a', 'attachments/a', '', 123, 'x'.repeat(300)],
    async (keys) => { batches.push(keys); order.push('objects'); }
  );

  assert.deepEqual(batches, [['attachments/a']], 'duplikat & key tidak valid dibuang');
  assert.equal(rows.length, 1);
  assert.deepEqual(order, ['objects', 'ledger'], 'objek dulu, ledger kemudian');
});
