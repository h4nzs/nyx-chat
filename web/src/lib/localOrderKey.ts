// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { openLocalNumber, openLocalNumbers, sealLocalNumber } from './localAtRest'
import { LOCAL_TIME_BUCKET_MS, orderBucketOf } from './localOrderBucket'

export { LOCAL_TIME_BUCKET_MS, orderBucketOf }

export interface SealedOrderRow {
  createdAt?: string | Date | null
  createdAtSealed?: string | null
  orderBucketMs?: number | null
}

export async function sealOrderInstant(ms: number | null | undefined): Promise<string | null> {
  return await sealLocalNumber(ms)
}

export async function openOrderInstant(row: SealedOrderRow): Promise<number | null> {
  const sealed = await openLocalNumber(row.createdAtSealed ?? null)
  if (sealed !== null) return sealed

  const legacy = row.createdAt
  if (legacy !== null && legacy !== undefined && legacy !== '') {
    const ms = legacy instanceof Date ? legacy.getTime() : Date.parse(legacy)
    if (Number.isFinite(ms)) return ms
  }

  const bucket = row.orderBucketMs
  return typeof bucket === 'number' && Number.isFinite(bucket) ? bucket : null
}

export async function resolveOrderInstants(
  rows: readonly SealedOrderRow[]
): Promise<(number | null)[]> {
  if (rows.length === 0) return []
  const sealed = await openLocalNumbers(rows.map((row) => row.createdAtSealed ?? null))
  return rows.map((row, index) => {
    const sealedInstant = sealed[index] ?? null
    if (sealedInstant !== null) return sealedInstant
    const legacy = row.createdAt
    if (legacy !== null && legacy !== undefined && legacy !== '') {
      const ms = legacy instanceof Date ? legacy.getTime() : Date.parse(legacy)
      if (Number.isFinite(ms)) return ms
    }
    const bucket = row.orderBucketMs
    return typeof bucket === 'number' && Number.isFinite(bucket) ? bucket : null
  })
}

export interface OrderFields {
  orderBucketMs: number | null
  createdAtSealed: string | null
}

export async function sealOrderFields(ms: number | null | undefined): Promise<OrderFields> {
  return {
    orderBucketMs: orderBucketOf(ms),
    createdAtSealed: await sealOrderInstant(ms)
  }
}

export function previousOrderBucket(bucketMs: number): number {
  return bucketMs - LOCAL_TIME_BUCKET_MS
}

export interface OlderPage<T> {
  page: T[]
  boundaryBucketMs: number | null
  boundaryInstantMs: number | null
}

export function pickOlderPage<T extends SealedOrderRow>(
  rows: readonly T[],
  instants: readonly (number | null)[],
  limit: number,
  beforeMs?: number | null
): OlderPage<T> {
  const picked: { row: T; instant: number }[] = []
  for (let i = 0; i < rows.length; i++) {
    const instant = instants[i]
    if (typeof instant !== 'number') continue
    if (typeof beforeMs === 'number' && instant > beforeMs) continue
    picked.push({ row: rows[i] as T, instant })
  }

  picked.sort((a, b) => b.instant - a.instant)
  const page = picked.slice(0, Math.max(0, limit)).reverse()

  const boundary = page[0]
  return {
    page: page.map((p) => p.row),
    boundaryBucketMs: boundary ? orderBucketOf(boundary.instant) : null,
    boundaryInstantMs: boundary ? boundary.instant : null
  }
}

export type NormalizedOrderRow<T> = T & {
  orderBucketMs: number | null
  createdAtSealed?: string | null
  createdAt?: string | Date | null
}

export async function ensureOrderFields<T extends SealedOrderRow>(
  row: T
): Promise<NormalizedOrderRow<T>> {
  const instant = await openOrderInstant(row)
  const orderBucketMs = orderBucketOf(instant) ?? orderBucketOf(row.orderBucketMs ?? null)

  if (row.createdAtSealed) return { ...row, orderBucketMs }

  const sealed = await sealOrderInstant(instant)
  if (!sealed) return { ...row, orderBucketMs }

  return { ...row, orderBucketMs, createdAtSealed: sealed, createdAt: null }
}

export function hasIndexableOrder(row: SealedOrderRow): boolean {
  return typeof row.orderBucketMs === 'number' && Number.isFinite(row.orderBucketMs)
}
