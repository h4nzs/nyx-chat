// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [AUDIT media purge] Ledger kepemilikan objek R2.
 *
 * Key objek sengaja acak (`<folder>/<uuid>`) supaya dump DB tidak mengaitkan
 * lampiran ke akun. Konsekuensinya server tidak bisa menemukan lampiran milik
 * seorang user dari bentuk key. Tabel `UploadedObject` menutup itu: baris
 * ditulis saat presign (satu-satunya titik server menerbitkan key) dan dipakai
 * untuk menghapus seluruh objek saat akun dihapus, dead-man switch, atau story
 * kedaluwarsa.
 *
 * Penghapusan objek dilakukan SEBELUM baris ledger. Kalau R2 gagal, baris tetap
 * ada sehingga percobaan berikutnya masih menemukan objeknya (retry aman).
 */

import { env } from '../config.js'
import { deriveBackupObjectKey } from './backupObject.js'
import { deleteR2Files, r2Configured } from './r2.js'
import { routingCandidates } from './routingIdentity.js'

/** Batas keras `DeleteObjects` S3/R2 per panggilan. */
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
  }
}

export type ObjectDeleter = (keys: string[]) => Promise<void>

const defaultDeleteObjects: ObjectDeleter = async (keys) => {
  await deleteR2Files(keys)
}

function validKeys(keys: unknown[]): string[] {
  return Array.from(new Set(
    keys.filter((key): key is string => typeof key === 'string' && key.length > 0 && key.length <= 255)
  ))
}

function batches<T>(items: T[], size = DELETE_OBJECT_BATCH): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/** Tag tanpa identitas untuk presign burner (tidak ada akun pemilik). */
export const TRANSIENT_OBJECT_OWNER_TAG = 'burner';

/** Catat objek yang baru diterbitkan presign. Gagal = presign gagal (fail-closed). */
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
      deleteAt: input.deleteAt ?? null,
    },
  })
}

/**
 * Catat objek sementara tanpa akun (burner). Tetap memakai tabel/penyapu yang
 * sama supaya objek burner tidak menggantungkan retensi pada lifecycle bucket.
 * `ownerTag` konstan bukan identitas: semua burner berbagi satu nilai, dan
 * penghapusan akun tidak menyentuhnya.
 */
export async function registerTransientObject(
  db: UploadLedgerDb,
  input: { objectKey: string; folder: string; deleteAt: Date }
): Promise<void> {
  await db.uploadedObject.create({
    data: {
      ownerTag: TRANSIENT_OBJECT_OWNER_TAG,
      objectKey: input.objectKey,
      folder: input.folder,
      deleteAt: input.deleteAt,
    },
  })
}

/**
 * Hapus SEMUA objek R2 milik user, lalu baris ledger-nya.
 * Dipakai `DELETE /api/users/me` dan dead-man switch (`jobs/systemSweeper.ts`).
 * Mengembalikan jumlah baris ledger yang dihapus.
 */
export async function purgeUserObjects(
  db: UploadLedgerDb,
  userId: string,
  deleteObjects: ObjectDeleter = defaultDeleteObjects
): Promise<number> {
  const ownerTags = await routingCandidates(userId)
  let deletedCount = 0

  // [AUDIT account-delete race] Hapus hanya baris yang objectKey-nya sudah
  // dibaca pada pass ini, lalu ulangi. Presign yang menyisip di antara baca dan
  // tulis tidak ikut terhapus dari ledger sebelum blob-nya dihapus; pass
  // berikutnya melihat baris baru itu. `deleteMany` by ownerTag lama bisa
  // menghapus baris baru tanpa menghapus blob-nya (yatim permanen).
  for (;;) {
    const rows = await db.uploadedObject.findMany({
      where: { ownerTag: { in: ownerTags } },
      select: { objectKey: true },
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

/**
 * Hapus SEMUA objek awan milik user: lampiran (ledger) + backup `.nyxbak`
 * (key HMAC, tidak tercakup ledger). Dipakai `DELETE /me` dan dead-man switch
 * supaya kedua jalur pemusnahan akun menghapus jumlah objek yang sama.
 */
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

/**
 * Hapus objek tertentu + lupa baris ledger-nya (unsend, hapus story, expiry).
 * Idempoten: key yang sudah tidak ada tetap dianggap selesai.
 */
export async function deleteObjectsAndForget(
  db: UploadLedgerDb,
  keys: unknown[],
  deleteObjects: ObjectDeleter = defaultDeleteObjects
): Promise<string[]> {
  const wanted = validKeys(keys)
  if (wanted.length === 0) return []
  for (const batch of batches(wanted)) await deleteObjects(batch)
  // Batch juga di sisi DB: daftar `in` dari sweeper story bisa ribuan key dan
  // melewati batas parameter Postgres.
  for (const batch of batches(wanted)) {
    await db.uploadedObject.deleteMany({ where: { objectKey: { in: batch } } })
  }
  return wanted
}
