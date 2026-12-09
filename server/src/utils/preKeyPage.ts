// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
//
// [docs/44 B] Paged one-time prekeys. A page holds consecutive X-Wing public
// keys in one row; a claim moves `nextIndex` forward atomically and the page is
// deleted once every key in it has been handed out.
import { Buffer } from 'buffer'
import { XWING_PUBLIC_KEY_BYTES } from '@nyx/shared'
import { prisma } from '../lib/prisma.js'
import { ApiError } from './errors.js'
import type { OneTimePreKeyRow } from './keyBundle.js'

/** One page is one upload; the client sends 50 keys, the cap is defence in depth. */
export const MAX_PREKEY_PAGE_SIZE = 100

export interface PackedPreKeyPage {
  startKeyId: number
  endKeyId: number
  pqPublicKeys: Buffer
}

/**
 * Packs a batch of keys into one page. Ids must be consecutive and ascending
 * because the page stores no per-key id: the id is derived from the offset.
 */
export function packPreKeyPage (
  keys: ReadonlyArray<{ keyId: number; pqPublicKey: Uint8Array }>
): PackedPreKeyPage {
  if (keys.length === 0) {
    throw new ApiError(400, 'At least one one-time pre-key is required.')
  }
  if (keys.length > MAX_PREKEY_PAGE_SIZE) {
    throw new ApiError(400, `A one-time pre-key page holds at most ${MAX_PREKEY_PAGE_SIZE} keys.`)
  }

  const buffers: Buffer[] = []
  let previousKeyId: number | undefined
  for (const key of keys) {
    if (!Number.isSafeInteger(key.keyId) || key.keyId < 0) {
      throw new ApiError(400, 'One-time pre-key ids must be non-negative integers.')
    }
    if (previousKeyId !== undefined && key.keyId !== previousKeyId + 1) {
      throw new ApiError(400, 'One-time pre-key ids must be consecutive and ascending.')
    }
    const bytes = Buffer.from(key.pqPublicKey)
    if (bytes.length !== XWING_PUBLIC_KEY_BYTES) {
      throw new ApiError(400, `A one-time pre-key must be a ${XWING_PUBLIC_KEY_BYTES}-byte X-Wing public key.`)
    }
    buffers.push(bytes)
    previousKeyId = key.keyId
  }

  return {
    startKeyId: keys[0]!.keyId,
    endKeyId: keys[keys.length - 1]!.keyId,
    pqPublicKeys: Buffer.concat(buffers)
  }
}

interface PreKeyPageRow {
  id: string
  startKeyId: number
  endKeyId: number
  nextIndex: number
  pqPublicKeys: Uint8Array
}

/** Reads the key at `index` (0-based) without touching the database. */
export function readPreKeyAt (page: PreKeyPageRow, index: number): OneTimePreKeyRow | null {
  const span = page.endKeyId - page.startKeyId
  if (!Number.isInteger(index) || index < 0 || index > span) return null

  const bytes = Buffer.from(page.pqPublicKeys)
  const offset = index * XWING_PUBLIC_KEY_BYTES
  if (bytes.length < offset + XWING_PUBLIC_KEY_BYTES) return null

  return {
    id: page.id,
    keyId: page.startKeyId + index,
    pqPublicKey: bytes.subarray(offset, offset + XWING_PUBLIC_KEY_BYTES)
  }
}

/**
 * Claims the lowest key across all pages of a device. The UPDATE is a single
 * statement, so the page row is locked for microseconds and a concurrent claim
 * waits for it (`FOR UPDATE`) instead of being told the pool is empty: one page
 * holds many keys, so `SKIP LOCKED` would drop a second claimant that arrives
 * while the first is still committing. An exhausted page is removed right after
 * the claim.
 */
export async function claimOneTimePreKey (deviceId: string): Promise<OneTimePreKeyRow | null> {
  const rows = await prisma.$queryRaw<PreKeyPageRow[]>`
    UPDATE "PreKeyPage"
    SET "nextIndex" = "nextIndex" + 1
    WHERE "id" = (
      SELECT "id" FROM "PreKeyPage"
      WHERE "deviceId" = ${deviceId}
        AND "nextIndex" <= ("endKeyId" - "startKeyId")
      ORDER BY "startKeyId" ASC
      LIMIT 1
      FOR UPDATE
    )
    RETURNING "id", "startKeyId", "endKeyId", "nextIndex", "pqPublicKeys"
  `

  const page = rows[0]
  if (!page) return null

  if (page.nextIndex > page.endKeyId - page.startKeyId) {
    await prisma.$executeRaw`DELETE FROM "PreKeyPage" WHERE "id" = ${page.id}`
  }

  return readPreKeyAt(page, page.nextIndex - 1)
}

/** Remaining keys across every page of a device. */
export async function countRemainingPreKeys (deviceId: string): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ remaining: number }>>`
    SELECT COALESCE(SUM("endKeyId" - "startKeyId" + 1 - "nextIndex"), 0)::int AS remaining
    FROM "PreKeyPage"
    WHERE "deviceId" = ${deviceId}
  `
  return Number(rows[0]?.remaining ?? 0)
}
