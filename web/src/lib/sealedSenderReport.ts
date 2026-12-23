// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Recipient-side report-reveal (docs/45 8F): the signed sender assertion stays
// sealed locally and is only sent when the recipient reports a message.

import { authFetch } from './api'

const ASSERTIONS_KEY = 'nyx_sealed_assertions_v1'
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

async function readSealedAssertions(): Promise<Record<string, string>> {
  try {
    const [{ getKvStore }, { decryptValueAtRest }] = await Promise.all([
      import('@lib/storage/appKv'),
      import('@lib/keychainDb')
    ])
    const sealed = (await (await getKvStore()).get<Record<string, string>>(ASSERTIONS_KEY)) ?? {}
    const out: Record<string, string> = {}
    for (const [messageId, value] of Object.entries(sealed)) {
      const plain = await decryptValueAtRest(value)
      if (plain) out[messageId] = plain
    }
    return out
  } catch {
    return {}
  }
}

async function writeSealedAssertions(records: Record<string, string>): Promise<void> {
  try {
    const [{ getKvStore }, { encryptValueAtRest }] = await Promise.all([
      import('@lib/storage/appKv'),
      import('@lib/keychainDb')
    ])
    const sealed: Record<string, string> = {}
    for (const [messageId, plain] of Object.entries(records)) {
      sealed[messageId] = await encryptValueAtRest(plain)
    }
    await (await getKvStore()).put({ key: ASSERTIONS_KEY, value: sealed })
  } catch {}
}

export async function rememberSealedSenderAssertion(
  messageId: string,
  assertion: SealedSenderAssertionRecord
): Promise<void> {
  try {
    const stored = await readSealedAssertions()
    if (memory.has(messageId) || stored[messageId]) return
    if (memory.size >= ASSERTION_MAX) {
      const oldest = memory.keys().next().value
      if (oldest !== undefined) memory.delete(oldest)
    }
    memory.set(messageId, assertion)
    stored[messageId] = JSON.stringify(assertion)
    const keys = Object.keys(stored)
    for (const key of keys.slice(0, Math.max(0, keys.length - ASSERTION_MAX))) delete stored[key]
    await writeSealedAssertions(stored)
  } catch {}
}

export async function getSealedSenderAssertion(
  messageId: string
): Promise<SealedSenderAssertionRecord | undefined> {
  const cached = memory.get(messageId)
  if (cached) return cached
  const stored = await readSealedAssertions()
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
}
