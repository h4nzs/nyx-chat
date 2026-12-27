// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { Conversation } from '@store/conversation'
import { createLogger } from './logger'

const logger = createLogger('lib/groupMetadata')

export interface GroupMeta {
  title?: string
  description?: string
  avatarUrl?: string
  avatarKey?: string
  avatarType?: string
  participants?: string[]
}

export interface ResolveGroupMetadataDeps {
  decrypt: (encryptedMetadata: string, conversationId: string) => Promise<GroupMeta | null>
  save: (conv: Conversation) => Promise<unknown>
  cacheParticipants: (conversationId: string, userIds: string[]) => void
}

export interface GroupMetaCandidate {
  id: string
  isGroup: boolean
  encryptedMetadata?: string | null
  decryptedMetadata?: GroupMeta | undefined
}

export async function resolveGroupMetadata(
  c: GroupMetaCandidate,
  deps: ResolveGroupMetadataDeps
): Promise<GroupMeta | undefined> {
  if (c.decryptedMetadata) return c.decryptedMetadata

  if (!c.isGroup || !c.encryptedMetadata) return undefined

  try {
    const decrypted = await deps.decrypt(c.encryptedMetadata, c.id)
    if (decrypted) {
      if (Array.isArray(decrypted.participants) && decrypted.participants.length > 0) {
        deps.cacheParticipants(c.id, decrypted.participants)
      }
      await deps.save({ ...c, decryptedMetadata: decrypted } as Conversation)
      return decrypted
    }
    return undefined
  } catch (e) {
    logger.warn('Failed to decrypt metadata for group', e)
    return undefined
  }
}
