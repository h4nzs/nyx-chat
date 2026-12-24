// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Recipient-side report-reveal (docs/45 8F): the signed sender assertion stays
// sealed locally and is only sent when the recipient reports a message.

import { authFetch } from './api'
import {
  readSealedJson,
  readSealedStringMap,
  writeSealedJson,
  writeSealedStringMap
} from './storage/sealedKv'

const ASSERTIONS_KEY = 'nyx_sealed_assertions_v1'
const ASSERTION_IDS_KEY = 'nyx_sealed_assertion_ids_v1'
const ASSERTION_MAX = 200

export interface SealedSenderAssertionRecord {
  kind: string
  conversationId: string
  recipientHandle: string
  content: string
  bucket: number
  senderUserId: string
  senderSigningKeyV2: string
  sig: string
}

const memory = new Map<string, SealedSenderAssertionRecord>()
let knownIds: Set<string> | null = null
let indexLoaded = false

async function loadKnownIds(): Promise<Set<string>> {
  if (knownIds) return knownIds
  const stored = await readSealedJson<string[]>(ASSERTION_IDS_KEY)
  knownIds = new Set(Array.isArray(stored) ? stored : [])
  indexLoaded = true
  return knownIds
}

async function saveKnownIds(ids: Set<string>): Promise<void> {
  knownIds = ids
  indexLoaded = true
  await writeSealedJson(ASSERTION_IDS_KEY, Array.from(ids))
}

export async function preloadSealedSenderAssertionIndex(): Promise<void> {
  if (indexLoaded) return
  const stored = await readSealedJson<string[]>(ASSERTION_IDS_KEY)
  knownIds = new Set(Array.isArray(stored) ? stored : [])
  indexLoaded = true
}

export function hasSealedSenderAssertion(messageId: string): boolean {
  return memory.has(messageId) || (knownIds?.has(messageId) ?? false)
}

export async function rememberSealedSenderAssertion(
  messageId: string,
  assertion: SealedSenderAssertionRecord
): Promise<void> {
  try {
    const stored = await readSealedStringMap(ASSERTIONS_KEY)
    const ids = await loadKnownIds()
    if (memory.has(messageId) || stored[messageId] || ids.has(messageId)) return
    if (memory.size >= ASSERTION_MAX) {
      const oldest = memory.keys().next().value
      if (oldest !== undefined) memory.delete(oldest)
    }
    memory.set(messageId, assertion)
    stored[messageId] = JSON.stringify(assertion)
    const keys = Object.keys(stored)
    for (const key of keys.slice(0, Math.max(0, keys.length - ASSERTION_MAX))) {
      delete stored[key]
      ids.delete(key)
      memory.delete(key)
    }
    ids.add(messageId)
    await writeSealedStringMap(ASSERTIONS_KEY, stored)
    await saveKnownIds(ids)
  } catch {}
}

export async function getSealedSenderAssertion(
  messageId: string
): Promise<SealedSenderAssertionRecord | undefined> {
  const cached = memory.get(messageId)
  if (cached) return cached
  const stored = await readSealedStringMap(ASSERTIONS_KEY)
  const plain = stored[messageId]
  if (!plain) return undefined
  try {
    const parsed = JSON.parse(plain) as SealedSenderAssertionRecord
    memory.set(messageId, parsed)
    return parsed
  } catch {
    return undefined
  }
}

export async function reportSealedSenderMessage(
  messageId: string,
  reason: string
): Promise<{ success: boolean; reportId: string }> {
  const assertion = await getSealedSenderAssertion(messageId)
  if (!assertion) throw new Error('SEALED_ASSERTION_UNAVAILABLE')
  return authFetch<{ success: boolean; reportId: string }>('/api/reports/reveal', {
    method: 'POST',
    body: JSON.stringify({ ...assertion, reason })
  })
}

export function resetSealedSenderAssertionsForTests(): void {
  memory.clear()
  knownIds = null
  indexLoaded = false
}
