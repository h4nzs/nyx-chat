// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DELETE_OBJECT_BATCH,
  deleteObjectsAndForget,
  purgeUserObjects,
  registerTransientObject,
  registerUploadedObject,
  setUploadedObjectDeleteAt,
  TRANSIENT_OBJECT_OWNER_TAG,
  type UploadLedgerDb
} from '../src/utils/uploadsLedger.js'
import { routingIdentity } from '../src/utils/routingIdentity.js'

interface Row {
  ownerTag: string
  objectKey: string
  folder: string
  deleteAt?: Date | null
}

function makeDb(rows: Row[]) {
  const created: Row[] = []
  const deleted: Array<Record<string, unknown>> = []
  const order: string[] = []
  const db: UploadLedgerDb = {
    uploadedObject: {
      async create({ data }) {
        created.push(data)
        rows.push(data)
        return data
      },
      async findMany({ where }) {
        const wanted = new Set(where.ownerTag.in)
        return rows
          .filter((row) => wanted.has(row.ownerTag))
          .map((row) => ({ objectKey: row.objectKey }))
      },
      async deleteMany({ where }) {
        deleted.push(where)
        order.push('ledger')
        const byOwner = (where as { ownerTag?: { in: string[] } }).ownerTag
        const byKey = (where as { objectKey?: { in: string[] } }).objectKey
        if (!byOwner && !byKey) return { count: 0 }
        const ownerSet = new Set(byOwner?.in ?? [])
        const keySet = new Set(byKey?.in ?? [])
        const before = rows.length
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          const row = rows[i]!
          if (ownerSet.has(row.ownerTag) || keySet.has(row.objectKey)) rows.splice(i, 1)
        }
        return { count: before - rows.length }
      },
      async updateMany({ where, data }) {
        const key = (where as { objectKey?: string }).objectKey
        const row = rows.find((item) => item.objectKey === key)
        if (!row) return { count: 0 }
        row.deleteAt = data.deleteAt ?? null
        return { count: 1 }
      }
    }
  }
  return { db, created, deleted, order }
}

test('registerUploadedObject stores a sealed tag, not userId', async () => {
  const { db, created } = makeDb([])
  await registerUploadedObject(db, {
    ownerId: 'u-han',
    objectKey: 'attachments/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    folder: 'attachments'
  })

  assert.equal(created.length, 1)
  assert.notEqual(created[0]!.ownerTag, 'u-han', 'the DB dump must not contain userId')
  assert.equal(
    created[0]!.ownerTag,
    await routingIdentity('u-han'),
    'deterministic so lookup stays a single value'
  )
})

test('registerUploadedObject stores deleteAt for expired objects', async () => {
  const { db, created } = makeDb([])
  const deleteAt = new Date('2026-12-13T00:00:00.000Z')
  await registerUploadedObject(db, {
    ownerId: 'u-han',
    objectKey: 'attachments/expiring',
    folder: 'attachments',
    deleteAt
  })

  assert.equal(created[0]!.deleteAt, deleteAt)
})

test('registerTransientObject uses a burner tag without userId and stores expiry', async () => {
  const { db, created } = makeDb([])
  const deleteAt = new Date('2026-12-13T00:00:00.000Z')
  await registerTransientObject(db, {
    objectKey: 'burner/transient',
    folder: 'burner',
    deleteAt
  })

  assert.equal(created[0]!.ownerTag, TRANSIENT_OBJECT_OWNER_TAG)
  assert.equal(created[0]!.deleteAt, deleteAt)
  assert.doesNotMatch(created[0]!.ownerTag, /^ENC2:/, 'not an account tag')
})

test('purgeUserObjects deletes objects in batches ≤1000 then ledger rows', async () => {
  const ownerTag = await routingIdentity('u-han')
  const rows: Row[] = Array.from({ length: DELETE_OBJECT_BATCH + 1 }, (_, i) => ({
    ownerTag,
    objectKey: `attachments/00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    folder: 'attachments'
  }))
  rows.push({
    ownerTag: await routingIdentity('u-other'),
    objectKey: 'attachments/foreign',
    folder: 'attachments'
  })
  const { db } = makeDb(rows)
  const batches: string[][] = []
  const callOrder: string[] = []

  const count = await purgeUserObjects(db, 'u-han', async (keys) => {
    batches.push(keys)
    callOrder.push('objects')
  })

  assert.equal(count, DELETE_OBJECT_BATCH + 1)
  assert.deepEqual(
    batches.map((b) => b.length),
    [DELETE_OBJECT_BATCH, 1],
    'S3/R2 batch capped at 1000'
  )
  assert.ok(!batches.flat().includes('attachments/foreign'), "other users' objects are excluded")
  assert.deepEqual(callOrder, ['objects', 'objects'])
  assert.equal(rows.length, 1, "only the other user's rows remain")
})

test('purgeUserObjects catches rows inserted after the fetch (no orphan blob)', async () => {
  const ownerTag = await routingIdentity('u-han')
  const rows: Row[] = [{ ownerTag, objectKey: 'attachments/old', folder: 'attachments' }]
  const { db } = makeDb(rows)
  const objectBatches: string[][] = []
  let injected = false
  const originalDeleteMany = db.uploadedObject.deleteMany
  db.uploadedObject.deleteMany = async (args) => {
    const result = await originalDeleteMany(args)
    if (!injected) {
      injected = true
      rows.push({ ownerTag, objectKey: 'attachments/late', folder: 'attachments' })
    }
    return result
  }

  const count = await purgeUserObjects(db, 'u-han', async (keys) => {
    objectBatches.push(keys)
  })

  assert.equal(count, 2, 'rows appearing mid-purge are still counted')
  assert.deepEqual(objectBatches, [['attachments/old'], ['attachments/late']])
  assert.equal(rows.length, 0, 'no ledger rows remain after the new rows are deleted')
})

test('an R2 failure does not delete ledger rows (retry still finds the objects)', async () => {
  const ownerTag = await routingIdentity('u-han')
  const rows: Row[] = [{ ownerTag, objectKey: 'attachments/a', folder: 'attachments' }]
  const { db } = makeDb(rows)

  await assert.rejects(
    purgeUserObjects(db, 'u-han', async () => {
      throw new Error('R2 down')
    }),
    /R2 down/
  )
  assert.equal(rows.length, 1, 'ledger rows are kept for the next attempt')
})

test('deleteObjectsAndForget: unique, key shape validated, ledger cleared too', async () => {
  const ownerTag = await routingIdentity('u-han')
  const rows: Row[] = [
    { ownerTag, objectKey: 'attachments/a', folder: 'attachments' },
    { ownerTag, objectKey: 'attachments/b', folder: 'attachments' }
  ]
  const { db, order } = makeDb(rows)
  const batches: string[][] = []

  await deleteObjectsAndForget(
    db,
    ['attachments/a', 'attachments/a', '', 123, 'x'.repeat(300)],
    async (keys) => {
      batches.push(keys)
      order.push('objects')
    }
  )

  assert.deepEqual(batches, [['attachments/a']], 'duplicates & invalid keys dropped')
  assert.equal(rows.length, 1)
  assert.deepEqual(order, ['objects', 'ledger'], 'objects first, ledger after')
})

test('setUploadedObjectDeleteAt confirms a pending row or reports a missing row', async () => {
  const ownerTag = await routingIdentity('u-han')
  const rows: Row[] = [
    { ownerTag, objectKey: 'attachments/a', folder: 'attachments', deleteAt: new Date(0) }
  ]
  const { db } = makeDb(rows)
  assert.equal(await setUploadedObjectDeleteAt(db, 'attachments/a', null), true)
  assert.equal(rows[0]!.deleteAt, null)
  assert.equal(await setUploadedObjectDeleteAt(db, 'attachments/missing', null), false)
})
