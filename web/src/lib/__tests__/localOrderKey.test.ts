// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi } from 'vitest'

vi.mock('../localAtRest', () => ({
  LOCAL_TIME_BUCKET_MS: 15 * 60 * 1000,
  sealLocalNumber: vi.fn(async (value: number | null | undefined) =>
    typeof value === 'number' && Number.isFinite(value)
      ? 'ENC1:' + Buffer.from(String(value), 'utf8').toString('base64')
      : null
  ),
  openLocalNumber: vi.fn(async (raw: number | string | null | undefined) => {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
    if (typeof raw !== 'string' || raw.length === 0) return null
    if (!raw.startsWith('ENC1:')) return null
    const payload = Buffer.from(raw.slice(5), 'base64').toString('utf8')
    if (payload.length === 0) return null
    const parsed = Number(payload)
    return Number.isFinite(parsed) ? parsed : null
  }),
  openLocalNumbers: vi.fn(async (raws: (number | string | null | undefined)[]) =>
    raws.map((raw) => {
      if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
      if (typeof raw !== 'string' || raw.length === 0) return null
      if (!raw.startsWith('ENC1:')) return null
      const payload = Buffer.from(raw.slice(5), 'base64').toString('utf8')
      if (payload.length === 0) return null
      const parsed = Number(payload)
      return Number.isFinite(parsed) ? parsed : null
    })
  )
}))

import {
  ensureOrderFields,
  hasIndexableOrder,
  LOCAL_TIME_BUCKET_MS,
  openOrderInstant,
  orderBucketOf,
  pickOlderPage,
  previousOrderBucket,
  resolveOrderInstants,
  sealOrderFields,
  type SealedOrderRow
} from '../localOrderKey'

const MIN = 60 * 1000
const BUCKET = LOCAL_TIME_BUCKET_MS
const B0 = Math.floor(Date.now() / BUCKET) * BUCKET - 10 * BUCKET

describe('orderBucketOf', () => {
  it('truncates time to a 15-minute bucket (floor) and accepts ISO/Date/number', () => {
    const ms = B0 + 7 * MIN + 123
    expect(orderBucketOf(ms)).toBe(B0)
    expect(orderBucketOf(new Date(ms))).toBe(B0)
    expect(orderBucketOf(new Date(ms).toISOString())).toBe(B0)
    expect(orderBucketOf(B0)).toBe(B0)
    expect(orderBucketOf(B0 - 1)).toBe(B0 - BUCKET)
  })

  it('returns null for an invalid value', () => {
    expect(orderBucketOf(null)).toBeNull()
    expect(orderBucketOf(undefined)).toBeNull()
    expect(orderBucketOf('')).toBeNull()
    expect(orderBucketOf('not-a-date')).toBeNull()
    expect(orderBucketOf(Number.NaN)).toBeNull()
  })
})

describe('sealOrderFields / openOrderInstant', () => {
  it('writes two layers: plaintext bucket + sealed precision instant', async () => {
    const ms = B0 + 3 * MIN
    const fields = await sealOrderFields(ms)
    expect(fields.orderBucketMs).toBe(B0)
    expect(fields.createdAtSealed).toMatch(/^ENC1:/)
    expect(fields.createdAtSealed).not.toContain(String(ms))
  })

  it('null/invalid is written as null in both layers', async () => {
    await expect(sealOrderFields(null)).resolves.toEqual({
      orderBucketMs: null,
      createdAtSealed: null
    })
    await expect(sealOrderFields(undefined)).resolves.toEqual({
      orderBucketMs: null,
      createdAtSealed: null
    })
  })

  it('reads precision: seal layer wins, then legacy ISO, then bucket', async () => {
    const precise = B0 + 5 * MIN
    const sealed = await sealOrderFields(precise)

    await expect(openOrderInstant(sealed)).resolves.toBe(precise)

    await expect(openOrderInstant({ createdAt: new Date(precise).toISOString() })).resolves.toBe(
      precise
    )

    await expect(openOrderInstant({ orderBucketMs: B0 })).resolves.toBe(B0)

    await expect(
      openOrderInstant({ createdAtSealed: 'ENC1:!!!', createdAt: new Date(precise).toISOString() })
    ).resolves.toBe(precise)

    await expect(openOrderInstant({})).resolves.toBeNull()
    await expect(openOrderInstant({ createdAt: 'not-a-date' })).resolves.toBeNull()
  })

  it('resolveOrderInstants is index-aligned with rows', async () => {
    const ms = B0 + MIN
    const rows: SealedOrderRow[] = [
      { orderBucketMs: B0 },
      { createdAt: new Date(ms).toISOString() },
      {}
    ]
    await expect(resolveOrderInstants(rows)).resolves.toEqual([B0, ms, null])
  })
})

describe('pickOlderPage', () => {
  async function candidates(offsetsMinutes: number[], base = B0): Promise<SealedOrderRow[]> {
    const rows: SealedOrderRow[] = []
    for (const off of offsetsMinutes) rows.push(await sealOrderFields(base + off * MIN))
    return rows
  }

  it('keeps legacy semantics: inclusive cursor, max limit, ordered old→new', async () => {
    const rows = await candidates([0, 1, 2, 3, 4])
    const instants = await resolveOrderInstants(rows)
    const before = B0 + 3 * MIN

    const { page } = pickOlderPage(rows, instants, 2, before)
    expect(page).toHaveLength(2)
    expect(page.map((r) => r.createdAtSealed && openOrderInstant(r))).toHaveLength(2)
    const pageInstants = await resolveOrderInstants(page)
    expect(pageInstants).toEqual([B0 + 2 * MIN, B0 + 3 * MIN])

    const inclusive = pickOlderPage(rows, instants, 10, B0 + 3 * MIN)
    await expect(resolveOrderInstants(inclusive.page)).resolves.toEqual([
      B0,
      B0 + MIN,
      B0 + 2 * MIN,
      B0 + 3 * MIN
    ])
  })

  it('returns the page cursor (bucket + precision of the oldest row)', async () => {
    const rows = await candidates([0, 1])
    const instants = await resolveOrderInstants(rows)
    const { page, boundaryBucketMs, boundaryInstantMs } = pickOlderPage(rows, instants, 2)
    expect(page).toHaveLength(2)
    expect(boundaryBucketMs).toBe(B0)
    expect(boundaryInstantMs).toBe(B0)
    expect(orderBucketOf(boundaryInstantMs)).toBe(boundaryBucketMs)
  })

  it('no cursor: page = limit newest messages, ordered old→new', async () => {
    const rows = await candidates([0, 1, 2, 3])
    const instants = await resolveOrderInstants(rows)
    const { page } = pickOlderPage(rows, instants, 2)
    await expect(resolveOrderInstants(page)).resolves.toEqual([B0 + 2 * MIN, B0 + 3 * MIN])
  })

  it('drops rows without time (never match an index range)', async () => {
    const rows = await candidates([0, 1])
    const instants = await resolveOrderInstants([...rows, {}])
    const { page } = pickOlderPage([...rows, {}], instants, 10)
    expect(page).toHaveLength(2)
  })

  it('limit 0 → empty page with no cursor', async () => {
    const rows = await candidates([0, 1])
    const instants = await resolveOrderInstants(rows)
    expect(pickOlderPage(rows, instants, 0)).toEqual({
      page: [],
      boundaryBucketMs: null,
      boundaryInstantMs: null
    })
  })
})

describe('previousOrderBucket', () => {
  it('steps back exactly one bucket (index reader step)', () => {
    expect(previousOrderBucket(B0)).toBe(B0 - BUCKET)
    expect(previousOrderBucket(B0 - 5 * BUCKET)).toBe(B0 - 6 * BUCKET)
  })
})

describe('ensureOrderFields', () => {
  it('new row: bucket is filled, precision enters the sealed layer, plaintext is dropped', async () => {
    const ms = B0 + 2 * MIN
    const row = await ensureOrderFields({ createdAt: new Date(ms).toISOString() })
    expect(row.orderBucketMs).toBe(B0)
    expect(row.createdAtSealed).toMatch(/^ENC1:/)
    expect(row.createdAt).toBeNull()
    expect(hasIndexableOrder(row)).toBe(true)
    await expect(openOrderInstant(row)).resolves.toBe(ms)
  })

  it('idempotent: already sealed rows are not rewritten', async () => {
    const sealed = await sealOrderFields(B0 + MIN)
    const once = await ensureOrderFields({ ...sealed, createdAt: null })
    const twice = await ensureOrderFields(once)
    expect(twice.createdAtSealed).toBe(once.createdAtSealed)
    expect(twice.orderBucketMs).toBe(B0)
  })

  it('old rows without a precision layer still get a bucket (can be indexed)', async () => {
    const row = await ensureOrderFields({ createdAt: null, orderBucketMs: B0 })
    expect(row.orderBucketMs).toBe(B0)
    expect(hasIndexableOrder(row)).toBe(true)
  })

  it('row without any time information → null bucket, still no crash', async () => {
    const row = await ensureOrderFields({})
    expect(row.orderBucketMs).toBeNull()
    expect(hasIndexableOrder(row)).toBe(false)
  })

  it('seal fails (vault locked) → plaintext is NOT deleted', async () => {
    const { sealLocalNumber } = await import('../localAtRest')
    const ms = B0 + 3 * MIN
    vi.mocked(sealLocalNumber).mockResolvedValueOnce(null)
    const row = await ensureOrderFields({ createdAt: new Date(ms).toISOString() })
    expect(row.createdAtSealed).toBeUndefined()
    expect(row.createdAt).toBe(new Date(ms).toISOString())
    expect(row.orderBucketMs).toBe(B0)
  })
})

describe('data provider integration (simulated, no IndexedDB)', () => {
  it('fetch-older page does not skip rows inside the boundary bucket', async () => {
    const all = await Promise.all([0, 4, 4.5, 10].map((off) => sealOrderFields(B0 + off * MIN)))
    const instants = await resolveOrderInstants(all)
    const byInstant = new Map(all.map((row, i) => [instants[i] as number, row]))

    const cursor = B0 + 4.5 * MIN

    const fetched: SealedOrderRow[] = []
    let fetchedInstants: (number | null)[] = []
    for (
      let bucket: number | null = orderBucketOf(cursor);
      bucket !== null;
      bucket = previousOrderBucket(bucket)
    ) {
      const inBucket = [...byInstant].filter(([instant]) => orderBucketOf(instant) === bucket)
      if (inBucket.length === 0) continue
      for (const [instant, row] of inBucket) {
        fetched.push(row)
        fetchedInstants.push(instant)
      }
      if (fetched.length >= 2) break
    }
    expect(fetched).toHaveLength(4)

    const { page } = pickOlderPage(fetched, fetchedInstants, 2, cursor)
    await expect(resolveOrderInstants(page)).resolves.toEqual([B0 + 4 * MIN, B0 + 4.5 * MIN])
  })

  it('the next page continues from the precision cursor (boundary row stays inclusive)', async () => {
    const all = await Promise.all([0, 4, 4.5, 10].map((off) => sealOrderFields(B0 + off * MIN)))
    const instants = await resolveOrderInstants(all)
    const first = pickOlderPage(all, instants, 2, B0 + 4.5 * MIN)
    expect(first.boundaryInstantMs).toBe(B0 + 4 * MIN)

    const second = pickOlderPage(all, instants, 2, first.boundaryInstantMs)
    const secondInstants = await resolveOrderInstants(second.page)
    expect(secondInstants).toEqual([B0, B0 + 4 * MIN])
    expect(second.boundaryInstantMs).toBe(B0)
  })
})
