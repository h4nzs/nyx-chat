// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Sealed KV values: every stored value is encrypted at rest with the account key.

import { getKvStore } from './appKv'
import { decryptValueAtRest, encryptValueAtRest } from '../keychainDb'

export async function readSealedStringMap(key: string): Promise<Record<string, string>> {
  try {
    const sealed = (await (await getKvStore()).get<Record<string, string>>(key)) ?? {}
    const out: Record<string, string> = {}
    for (const [entryKey, value] of Object.entries(sealed)) {
      const plain = await decryptValueAtRest(value)
      if (typeof plain === 'string' && plain.length > 0) out[entryKey] = plain
    }
    return out
  } catch {
    return {}
  }
}

export async function writeSealedStringMap(
  key: string,
  map: Record<string, string>
): Promise<void> {
  try {
    const sealed: Record<string, string> = {}
    for (const [entryKey, value] of Object.entries(map)) {
      sealed[entryKey] = await encryptValueAtRest(value)
    }
    await (await getKvStore()).put({ key, value: sealed })
  } catch {}
}

export async function readSealedJson<T>(key: string): Promise<T | null> {
  try {
    const stored = await (await getKvStore()).get<string>(key)
    if (!stored) return null
    const plain = await decryptValueAtRest(stored)
    return plain ? (JSON.parse(plain) as T) : null
  } catch {
    return null
  }
}

export async function writeSealedJson(key: string, value: unknown | null): Promise<void> {
  try {
    const store = await getKvStore()
    if (value === null) {
      await store.delete(key)
      return
    }
    await store.put({ key, value: await encryptValueAtRest(JSON.stringify(value)) })
  } catch {}
}
