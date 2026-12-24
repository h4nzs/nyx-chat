// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Private per-conversation mailbox grant secret: never shared in metadata, so a
// group member holding the shared delivery token cannot mint pull credentials.

import { bytesToBase64Url } from './base64url'
import { readSealedStringMap, writeSealedStringMap } from './storage/sealedKv'

const SECRETS_KEY = 'nyx_mailbox_grant_secrets_v1'
const memory = new Map<string, string>()

function newGrantToken(): string {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)))
}

export function createMailboxGrantToken(): string {
  return newGrantToken()
}

export async function storeMailboxGrantToken(
  conversationId: string,
  grantToken: string
): Promise<void> {
  memory.set(conversationId, grantToken)
  const stored = await readSealedStringMap(SECRETS_KEY)
  stored[conversationId] = grantToken
  await writeSealedStringMap(SECRETS_KEY, stored)
}

export async function getOrCreateMailboxGrantToken(conversationId: string): Promise<string> {
  const cached = memory.get(conversationId)
  if (cached) return cached
  const stored = await readSealedStringMap(SECRETS_KEY)
  const existing = stored[conversationId]
  if (existing) {
    memory.set(conversationId, existing)
    return existing
  }
  const created = newGrantToken()
  await storeMailboxGrantToken(conversationId, created)
  return created
}

export function resetMailboxGrantSecretsForTests(): void {
  memory.clear()
}
