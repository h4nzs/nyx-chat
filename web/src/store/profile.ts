// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { createWithEqualityFn } from 'zustand/traditional'
import { decryptProfile } from '@lib/crypto-worker-proxy'
import { getProfileKey } from '@lib/keychainDb'
import { getAppRow, putAppRow } from '@lib/storage/appStorage'
import type { ProfileCacheRecord } from '@lib/storage/types'
import { sealLocalNumber } from '@lib/localAtRest'
import type { UserId } from '@nyx/shared'
import { createLogger } from '../lib/logger'

const logger = createLogger('store/profile')

export type DecryptedProfile = {
  name: string
  username?: string
  description?: string | null
  avatarUrl?: string | null
  avatarCipherUrl?: string | null
  avatarKey?: string | null
  avatarType?: string | null
  autoDestructDays?: number | null
}

async function resolveProfileAvatar(profile: DecryptedProfile): Promise<DecryptedProfile> {
  const cipherUrl =
    profile.avatarCipherUrl ??
    (profile.avatarUrl && !profile.avatarUrl.startsWith('blob:') ? profile.avatarUrl : null)

  if (!cipherUrl) return { ...profile, avatarCipherUrl: null }
  if (!profile.avatarKey) return { ...profile, avatarCipherUrl: cipherUrl }

  const { resolveAvatarObjectUrl } = await import('@lib/encryptedAvatar')
  const pending = resolveAvatarObjectUrl(cipherUrl, profile.avatarKey, profile.avatarType)
  if (!pending) return { ...profile, avatarCipherUrl: cipherUrl, avatarUrl: null }

  try {
    const displayUrl = await pending
    return { ...profile, avatarCipherUrl: cipherUrl, avatarUrl: displayUrl }
  } catch (error) {
    logger.warn('[Profile] Failed to decrypt avatar', error)
    return { ...profile, avatarCipherUrl: cipherUrl, avatarUrl: null }
  }
}

type ProfileState = {
  profiles: Record<string, DecryptedProfile>
  decryptAndCache: (
    userId: string | UserId,
    encryptedProfile: string | null
  ) => Promise<DecryptedProfile>
  getCacheOnly: (
    userId: string | UserId,
    encryptedProfile: string | null
  ) => Promise<DecryptedProfile | null>
}

const inflightCacheOnly = new Map<string, Promise<DecryptedProfile | null>>()
const inflightDecrypt = new Map<string, Promise<DecryptedProfile>>()

export const useProfileStore = createWithEqualityFn<ProfileState>(
  (set, get) => ({
    profiles: {},

    getCacheOnly: async (userId, encryptedProfile): Promise<DecryptedProfile | null> => {
      if (!encryptedProfile) return null
      const cacheKey = `${userId}_${encryptedProfile.substring(0, 32)}`

      const cached = get().profiles[cacheKey]
      if (cached) return cached

      const active = inflightCacheOnly.get(cacheKey)
      if (active) return active
      const task = (async () => {
        const cachedProfile = await getAppRow<ProfileCacheRecord>('profileCache', userId)
        if (cachedProfile && cachedProfile.encryptedHash === encryptedProfile) {
          const parsed = await resolveProfileAvatar({
            name: cachedProfile.name,
            avatarUrl: cachedProfile.avatarUrl,
            avatarKey: cachedProfile.avatarKey,
            avatarType: cachedProfile.avatarType,
            description: cachedProfile.description
          })
          set((state) => ({
            profiles: { ...state.profiles, [cacheKey]: parsed, [String(userId)]: parsed }
          }))
          return parsed
        }
        return null
      })()
      inflightCacheOnly.set(cacheKey, task)
      try {
        return await task
      } finally {
        if (inflightCacheOnly.get(cacheKey) === task) inflightCacheOnly.delete(cacheKey)
      }
    },

    decryptAndCache: async (userId, encryptedProfile) => {
      const cacheKey = encryptedProfile ? `${userId}_${encryptedProfile.substring(0, 32)}` : userId
      const idKey = String(userId)

      const cached =
        get().profiles[cacheKey] ?? (encryptedProfile ? undefined : get().profiles[idKey])
      if (cached) return cached

      const fallback: DecryptedProfile = { name: 'Encrypted User' }
      if (!encryptedProfile) return fallback

      const active = inflightDecrypt.get(cacheKey)
      if (active) return active
      const task = (async () => {
        const cachedProfile = await getAppRow<ProfileCacheRecord>('profileCache', userId)
        if (cachedProfile && cachedProfile.encryptedHash === encryptedProfile) {
          const parsed = await resolveProfileAvatar({
            name: cachedProfile.name,
            avatarUrl: cachedProfile.avatarUrl,
            avatarKey: cachedProfile.avatarKey,
            avatarType: cachedProfile.avatarType,
            description: cachedProfile.description
          })
          set((state) => ({ profiles: { ...state.profiles, [cacheKey]: parsed, [idKey]: parsed } }))
          return parsed
        }

        try {
          const profileKey = await getProfileKey(userId)
          if (!profileKey) return fallback

          const jsonString = await decryptProfile(encryptedProfile, profileKey)
          const raw = JSON.parse(jsonString) as DecryptedProfile
          const parsed = await resolveProfileAvatar(raw)

          set((state) => ({ profiles: { ...state.profiles, [cacheKey]: parsed, [idKey]: parsed } }))

          await putAppRow('profileCache', userId, {
            id: userId as UserId,
            name: parsed.name,
            avatarUrl: parsed.avatarCipherUrl || parsed.avatarUrl || null,
            avatarKey: parsed.avatarKey || null,
            avatarType: parsed.avatarType || null,
            description: parsed.description || null,
            encryptedHash: encryptedProfile,
            updatedAt: (await sealLocalNumber(Date.now())) ?? Date.now()
          })

          return parsed
        } catch (e) {
          logger.error(`Failed to decrypt profile for ${userId}`, e)
          return fallback
        }
      })()
      inflightDecrypt.set(cacheKey, task)
      try {
        return await task
      } finally {
        if (inflightDecrypt.get(cacheKey) === task) inflightDecrypt.delete(cacheKey)
      }
    }
  }),
  Object.is
)

export async function hydrateProfileForPlainId(
  userId: string | UserId,
  encryptedProfile?: string | null
): Promise<DecryptedProfile | null> {
  const store = useProfileStore.getState()
  const idKey = String(userId)
  const direct = store.profiles[idKey]
  if (direct) return direct

  const cachedProfile = await getAppRow<ProfileCacheRecord>('profileCache', userId).catch(
    () => undefined
  )
  if (cachedProfile) {
    const parsed = await resolveProfileAvatar({
      name: cachedProfile.name,
      avatarUrl: cachedProfile.avatarUrl,
      avatarKey: cachedProfile.avatarKey,
      avatarType: cachedProfile.avatarType,
      description: cachedProfile.description
    })
    useProfileStore.setState((state) => ({
      profiles: state.profiles[idKey] ? state.profiles : { ...state.profiles, [idKey]: parsed }
    }))
    return parsed
  }

  if (encryptedProfile) {
    return store.decryptAndCache(userId, encryptedProfile)
  }
  return null
}
