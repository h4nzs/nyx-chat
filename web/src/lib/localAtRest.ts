// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { decryptValueAtRest, encryptValueAtRest, AT_REST_PREFIX } from './keychainDb'
import * as keychainModule from './keychainDb'
export async function sealLocalNumber(value: number | null | undefined): Promise<string | null> {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return await encryptValueAtRest(String(value))
}

export async function openLocalNumber(
  raw: number | string | null | undefined
): Promise<number | null> {
  if (typeof raw !== 'string' || !raw.startsWith(AT_REST_PREFIX)) return null
  const plain = await decryptValueAtRest(raw)
  if (!plain) return null
  const parsed = Number(plain)
  return Number.isFinite(parsed) ? parsed : null
}

type TextLike = string | null | undefined

export async function sealLocalText(value: TextLike): Promise<string | null> {
  if (typeof value !== 'string' || value.length === 0) return null
  return await encryptValueAtRest(value)
}

export async function openLocalText(raw: unknown): Promise<string | null> {
  if (typeof raw !== 'string' || raw.length === 0) return null
  if (!raw.startsWith(AT_REST_PREFIX)) return null
  return await decryptValueAtRest(raw)
}

export async function sealLocalFlag(value: boolean | null | undefined): Promise<string | null> {
  if (typeof value !== 'boolean') return null
  return await encryptValueAtRest(value ? 'true' : 'false')
}

export async function openLocalFlag(raw: unknown): Promise<boolean | null> {
  if (typeof raw !== 'string' || !raw.startsWith(AT_REST_PREFIX)) return null
  const plain = await decryptValueAtRest(raw)
  if (plain === 'true') return true
  if (plain === 'false') return false
  return null
}

export async function readLocalExpiresAt(
  raw: string | number | null | undefined
): Promise<number | null> {
  return await openLocalNumber(raw ?? null)
}

export async function isExpiredMessageRow(
  row: { expiresAt?: string | number | null; autoDelete?: boolean | string | null },
  now: number
): Promise<boolean> {
  if ((await openLocalFlag(row.autoDelete)) !== true) return false
  const expiresAt = await readLocalExpiresAt(row.expiresAt)
  return expiresAt !== null && expiresAt <= now
}

async function decryptEnc1Values(raws: unknown[]): Promise<(string | null)[]> {
  const out: (string | null)[] = raws.map(() => null)
  const indexes: number[] = []
  const values: string[] = []
  raws.forEach((raw, index) => {
    if (typeof raw === 'string' && raw.startsWith(AT_REST_PREFIX)) {
      indexes.push(index)
      values.push(raw)
    }
  })
  if (indexes.length === 0) return out
  let batchDecrypt: ((items: string[]) => Promise<(string | null)[]>) | undefined
  try {
    const candidate = keychainModule.decryptValuesAtRest
    if (typeof candidate === 'function') batchDecrypt = candidate.bind(keychainModule)
  } catch {}
  const plains: (string | null)[] = batchDecrypt
    ? await batchDecrypt(values)
    : await Promise.all(values.map((value) => decryptValueAtRest(value).catch(() => null)))
  plains.forEach((plain, i) => {
    out[indexes[i]!] = plain
  })
  return out
}

async function sealEnc1Values(values: (string | null)[]): Promise<(string | null)[]> {
  const out: (string | null)[] = values.map(() => null)
  const indexes: number[] = []
  const plaintexts: string[] = []
  values.forEach((value, index) => {
    if (typeof value === 'string' && value.length > 0) {
      indexes.push(index)
      plaintexts.push(value)
    }
  })
  if (indexes.length === 0) return out
  let batchEncrypt: ((items: string[]) => Promise<string[]>) | undefined
  try {
    const candidate = keychainModule.encryptValuesAtRest
    if (typeof candidate === 'function') batchEncrypt = candidate.bind(keychainModule)
  } catch {}
  const sealed = batchEncrypt
    ? await batchEncrypt(plaintexts)
    : await Promise.all(
        plaintexts.map((value) =>
          encryptValueAtRest(value).catch(() => {
            throw new Error('At-rest seal failed')
          })
        )
      )
  sealed.forEach((value, i) => {
    out[indexes[i]!] = value
  })
  return out
}

export async function openLocalFlags(raws: unknown[]): Promise<(boolean | null)[]> {
  const plains = await decryptEnc1Values(raws)
  return plains.map((plain) => {
    if (plain === 'true') return true
    if (plain === 'false') return false
    return null
  })
}

export async function openLocalTexts(raws: unknown[]): Promise<(string | null)[]> {
  return await decryptEnc1Values(raws)
}

export async function openLocalNumbers(
  raws: (string | number | null | undefined)[]
): Promise<(number | null)[]> {
  const plains = await decryptEnc1Values(raws)
  return plains.map((plain) => {
    if (plain === null) return null
    const parsed = Number(plain)
    return Number.isFinite(parsed) ? parsed : null
  })
}

export async function sealLocalFlags(
  values: (boolean | null | undefined)[]
): Promise<(string | null)[]> {
  return await sealEnc1Values(
    values.map((value) => (typeof value === 'boolean' ? (value ? 'true' : 'false') : null))
  )
}

export async function sealLocalTexts(values: TextLike[]): Promise<(string | null)[]> {
  return await sealEnc1Values(
    values.map((value) => (typeof value === 'string' && value.length > 0 ? value : null))
  )
}

export async function sealLocalNumbers(
  values: (number | null | undefined)[]
): Promise<(string | null)[]> {
  return await sealEnc1Values(
    values.map((value) =>
      typeof value === 'number' && Number.isFinite(value) ? String(value) : null
    )
  )
}

export async function readLocalExpiresAtBatch(
  raws: (string | number | null | undefined)[]
): Promise<(number | null)[]> {
  return await openLocalNumbers(raws)
}

export async function isExpiredMessageRows<T extends object>(
  rows: readonly T[],
  now: number
): Promise<boolean[]> {
  if (rows.length === 0) return []
  const plains = await decryptEnc1Values(
    rows.flatMap((row) => {
      const value = row as { autoDelete?: unknown; expiresAt?: unknown }
      return [value.autoDelete, value.expiresAt]
    })
  )
  return rows.map((_row, index) => {
    const auto = plains[index * 2]
    if (auto !== 'true') return false
    const rawExpiry = plains[index * 2 + 1]
    if (rawExpiry === null || rawExpiry === undefined) return false
    const expiresAt = Number(rawExpiry)
    return Number.isFinite(expiresAt) && expiresAt <= now
  })
}
