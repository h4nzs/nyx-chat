// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { createLogger } from './logger'

const logger = createLogger('lib/ktSubject')
const SUBJECT_CACHE_MAX = 500

export const KT_SUBJECT_MISS_RETRY_MS = 60 * 1000

const subjectCache = new Map<string, string>()
const missingUntil = new Map<string, number>()

export interface KtSubjectProfile {
  username?: string | undefined
}

export interface KtSubjectDeps {
  cachedProfiles?: () => Record<string, KtSubjectProfile | undefined>
  participant?: (
    userId: string
  ) => { username?: string; encryptedProfile?: string | null } | undefined
  contactProfile?: (userId: string) => Promise<string | null | undefined>
  decryptProfile?: (userId: string, encryptedProfile: string) => Promise<KtSubjectProfile | null>
}

export function clearKtSubjectCache(): void {
  subjectCache.clear()
  missingUntil.clear()
}

export async function resolvePeerUsername(
  userId: string,
  deps: KtSubjectDeps = {},
  now: number = Date.now()
): Promise<string | undefined> {
  if (!userId) return undefined
  const cached = subjectCache.get(userId)
  if (cached) return cached

  const retryAt = missingUntil.get(userId)
  if (retryAt !== undefined && now < retryAt) return undefined

  const found = await findUsername(userId, deps)
  if (!found) {
    missingUntil.set(userId, now + KT_SUBJECT_MISS_RETRY_MS)
    return undefined
  }
  remember(userId, found)
  return found
}

function remember(userId: string, username: string): void {
  if (subjectCache.size >= SUBJECT_CACHE_MAX) {
    const oldest = subjectCache.keys().next().value
    if (oldest !== undefined) subjectCache.delete(oldest)
  }
  missingUntil.delete(userId)
  subjectCache.set(userId, username)
}

function normalize(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

async function findUsername(userId: string, deps: KtSubjectDeps): Promise<string | undefined> {
  const warnings: string[] = []

  try {
    const cachedProfiles = deps.cachedProfiles
      ? deps.cachedProfiles()
      : await defaultCachedProfiles()
    const direct = normalize(cachedProfiles[userId]?.username)
    if (direct) return direct
    const composite = Object.entries(cachedProfiles).find(
      ([key]) => key.startsWith(`${userId}_`) && key.length > userId.length + 1
    )
    const fromComposite = normalize(composite?.[1]?.username)
    if (fromComposite) return fromComposite
  } catch (error) {
    warnings.push(`profile-cache: ${(error as Error).message}`)
  }

  let participant: { username?: string; encryptedProfile?: string | null } | undefined
  try {
    participant = await (deps.participant ?? defaultParticipant)(userId)
  } catch (error) {
    warnings.push(`participant: ${(error as Error).message}`)
  }

  const fromParticipant = normalize(participant?.username)
  if (fromParticipant) return fromParticipant

  const decrypt = deps.decryptProfile ?? defaultDecryptProfile

  for (const ciphertext of [participant?.encryptedProfile, await contactCiphertext(userId, deps)]) {
    if (!ciphertext) continue
    try {
      const decrypted = await decrypt(userId, ciphertext)
      const username = normalize(decrypted?.username)
      if (username) return username
    } catch (error) {
      warnings.push(`decrypt: ${(error as Error).message}`)
    }
  }

  if (warnings.length > 0) {
    logger.warn('[KT] Peer username cannot be derived yet:', { userId, warnings })
  }
  return undefined
}

async function contactCiphertext(
  userId: string,
  deps: KtSubjectDeps
): Promise<string | null | undefined> {
  try {
    const contactProfile = deps.contactProfile ?? defaultContactProfile
    return await contactProfile(userId)
  } catch (error) {
    logger.warn('[KT] Failed to read contacts for the log subject:', (error as Error).message)
    return undefined
  }
}

async function defaultCachedProfiles(): Promise<Record<string, KtSubjectProfile | undefined>> {
  const { useProfileStore } = await import('@store/profile')
  return useProfileStore.getState().profiles as Record<string, KtSubjectProfile | undefined>
}

async function defaultParticipant(
  userId: string
): Promise<{ username?: string; encryptedProfile?: string | null } | undefined> {
  const [{ useConversationStore }, { getParticipantUserId }] = await Promise.all([
    import('@store/conversation'),
    import('@nyx/shared')
  ])
  const conversations = useConversationStore.getState().conversations
  const sorted = conversations.toSorted(
    (a, b) => Number(b.isGroup ?? false) - Number(a.isGroup ?? false)
  )
  for (const conversation of sorted) {
    const participant = conversation.participants?.find((p) => getParticipantUserId(p) === userId)
    if (participant) {
      return {
        username: participant.username,
        encryptedProfile: participant.encryptedProfile ?? null
      }
    }
  }
  return undefined
}

async function defaultContactProfile(userId: string): Promise<string | null | undefined> {
  const { getContact } = await import('@lib/contactStore')
  const contact = await getContact(userId)
  return contact?.encryptedProfile ?? null
}

async function defaultDecryptProfile(
  userId: string,
  encryptedProfile: string
): Promise<KtSubjectProfile | null> {
  const { useProfileStore } = await import('@store/profile')
  const profile = await useProfileStore.getState().decryptAndCache(userId, encryptedProfile)
  return profile ?? null
}
