// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Keys are random, so this ledger is the only way to find a user's objects for deletion.

import { env } from '../config.js'
import { deriveBackupObjectKey } from './backupObject.js'
import { deleteR2Files, r2Configured } from './r2.js'
import { routingCandidates } from './routingIdentity.js'

export const DELETE_OBJECT_BATCH = 1000

export interface UploadLedgerDb {
  uploadedObject: {
    create(args: {
      data: { ownerTag: string; objectKey: string; folder: string; deleteAt?: Date | null }
    }): Promise<unknown>
    findMany(args: {
      where: { ownerTag: { in: string[] } }
      select: { objectKey: true }
    }): Promise<Array<{ objectKey: string }>>
    deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>
    updateMany(args: {
      where: Record<string, unknown>
      data: { deleteAt?: Date | null }
    }): Promise<{ count: number }>
  }
}

export type ObjectDeleter = (keys: string[]) => Promise<void>

const defaultDeleteObjects: ObjectDeleter = async (keys) => {
  await deleteR2Files(keys)
}

function validKeys(keys: unknown[]): string[] {
  return Array.from(
    new Set(
      keys.filter(
        (key): key is string => typeof key === 'string' && key.length > 0 && key.length <= 255
      )
    )
  )
}

function batches<T>(items: T[], size = DELETE_OBJECT_BATCH): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

export const TRANSIENT_OBJECT_OWNER_TAG = 'burner'

export async function registerUploadedObject(
  db: UploadLedgerDb,
  input: { ownerId: string; objectKey: string; folder: string; deleteAt?: Date }
): Promise<void> {
  const [ownerTag] = await routingCandidates(input.ownerId)
  await db.uploadedObject.create({
    data: {
      ownerTag: ownerTag!,
      objectKey: input.objectKey,
      folder: input.folder,
      deleteAt: input.deleteAt ?? null
    }
  })
}

export async function registerTransientObject(
  db: UploadLedgerDb,
  input: { objectKey: string; folder: string; deleteAt: Date }
): Promise<void> {
  await db.uploadedObject.create({
    data: {
      ownerTag: TRANSIENT_OBJECT_OWNER_TAG,
      objectKey: input.objectKey,
      folder: input.folder,
      deleteAt: input.deleteAt
    }
  })
}

export async function purgeUserObjects(
  db: UploadLedgerDb,
  userId: string,
  deleteObjects: ObjectDeleter = defaultDeleteObjects
): Promise<number> {
  const ownerTags = await routingCandidates(userId)
  let deletedCount = 0

  // Delete only rows whose key was read in this pass; a concurrent presign must survive for the next pass.
  for (;;) {
    const rows = await db.uploadedObject.findMany({
      where: { ownerTag: { in: ownerTags } },
      select: { objectKey: true }
    })
    if (rows.length === 0) break

    const keys = validKeys(rows.map((row) => row.objectKey))
    if (keys.length === 0) break
    for (const batch of batches(keys)) await deleteObjects(batch)

    const deleted = await db.uploadedObject.deleteMany({ where: { objectKey: { in: keys } } })
    if (deleted.count === 0) {
      throw new Error('LEDGER_DELETE_MADE_NO_PROGRESS')
    }
    deletedCount += deleted.count
  }

  return deletedCount
}

export async function purgeUserCloudObjects(
  db: UploadLedgerDb,
  userId: string,
  deleteObjects: ObjectDeleter = defaultDeleteObjects
): Promise<number> {
  const deleted = await purgeUserObjects(db, userId, deleteObjects)
  if (r2Configured()) {
    await deleteObjects([deriveBackupObjectKey(env.backupKeySecret, userId)])
  }
  return deleted
}

export async function deleteObjectsAndForget(
  db: UploadLedgerDb,
  keys: unknown[],
  deleteObjects: ObjectDeleter = defaultDeleteObjects
): Promise<string[]> {
  const wanted = validKeys(keys)
  if (wanted.length === 0) return []
  for (const batch of batches(wanted)) await deleteObjects(batch)
  for (const batch of batches(wanted)) {
    await db.uploadedObject.deleteMany({ where: { objectKey: { in: batch } } })
  }
  return wanted
}

export async function setUploadedObjectDeleteAt(
  db: UploadLedgerDb,
  objectKey: string,
  deleteAt: Date | null
): Promise<boolean> {
  const result = await db.uploadedObject.updateMany({
    where: { objectKey },
    data: { deleteAt }
  })
  return result.count > 0
}

export async function forgetUploadedObject(db: UploadLedgerDb, objectKey: string): Promise<void> {
  await db.uploadedObject.deleteMany({ where: { objectKey } })
}

interface UploadLedgerLookupDb extends UploadLedgerDb {
  uploadedObject: UploadLedgerDb['uploadedObject'] & {
    findFirst(args: {
      where: { objectKey: string }
      select: { objectKey: true }
    }): Promise<{ objectKey: string } | null>
  }
}

export async function uploadedObjectExists(
  db: UploadLedgerDb,
  objectKey: string
): Promise<boolean> {
  const row = await (db as UploadLedgerLookupDb).uploadedObject.findFirst({
    where: { objectKey },
    select: { objectKey: true }
  })
  return Boolean(row)
}
