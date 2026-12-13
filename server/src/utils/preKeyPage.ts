// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
import { Buffer } from 'buffer'
import { XWING_PUBLIC_KEY_BYTES } from '@nyx/shared'
import { prisma } from '../lib/prisma.js'
import { ApiError } from './errors.js'
import type { OneTimePreKeyRow } from './keyBundle.js'

export const MAX_PREKEY_PAGE_SIZE = 100

export interface PackedPreKeyPage {
  startKeyId: number
  endKeyId: number
  pqPublicKeys: Buffer
}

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

// Claim in one statement: SKIP LOCKED would drop a second claimant while the first commits.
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

export async function countRemainingPreKeys (deviceId: string): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ remaining: number }>>`
    SELECT COALESCE(SUM("endKeyId" - "startKeyId" + 1 - "nextIndex"), 0)::int AS remaining
    FROM "PreKeyPage"
    WHERE "deviceId" = ${deviceId}
  `
  return Number(rows[0]?.remaining ?? 0)
}
