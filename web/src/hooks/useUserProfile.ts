// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useState, useEffect } from 'react'
import { useProfileStore, DecryptedProfile, hydrateProfileForPlainId } from '@store/profile'
import type { UserId } from '@nyx/shared'
import i18n from '../i18n'

export function useUserProfile(
  userInput?:
    | {
        id: string | UserId
        encryptedProfile?: string | null
        name?: string
        avatarUrl?: string | null
        description?: string | null
      }
    | UserId
    | null
    | undefined
) {
  const user =
    typeof userInput === 'string'
      ? { id: userInput, encryptedProfile: undefined, name: undefined, avatarUrl: undefined }
      : userInput

  const cacheKey = user?.encryptedProfile
    ? `${user.id}_${user.encryptedProfile.substring(0, 32)}`
    : user?.id

  // Also read the plain-id alias: decryptAndCache writes both keys, so a profile decrypted anywhere shows up here.
  const cachedProfile = useProfileStore((s) => {
    if (!cacheKey) return undefined
    return s.profiles[cacheKey] ?? (user?.id ? s.profiles[String(user.id)] : undefined)
  })
  const decryptAndCache = useProfileStore((s) => s.decryptAndCache)
  const getCacheOnly = useProfileStore((s) => s.getCacheOnly)

  const [localProfile, setLocalProfile] = useState<DecryptedProfile | null>(null)

  useEffect(() => {
    if (!user || !user.id) return
    if (cachedProfile) return

    if (!user.encryptedProfile) {
      let mounted = true
      hydrateProfileForPlainId(user.id)
        .then((p) => {
          if (mounted && p) setLocalProfile(p)
        })
        .catch(() => {})
      return () => {
        mounted = false
      }
    }

    let isMounted = true

    const loadProfile = async () => {
      const quickCache = await getCacheOnly(user.id, user.encryptedProfile!)
      if (isMounted && quickCache) {
        setLocalProfile(quickCache)
        return
      }

      const decrypted = await decryptAndCache(user.id, user.encryptedProfile!)
      if (isMounted) setLocalProfile(decrypted)
    }

    loadProfile()

    return () => {
      isMounted = false
    }
  }, [user?.id, user?.encryptedProfile, cachedProfile, getCacheOnly, decryptAndCache])

  if (!user)
    return {
      name: i18n.t('common:defaults.unknown', 'Unknown'),
      avatarUrl: null,
      description: null
    }
  if (cachedProfile) return cachedProfile
  if (localProfile) return localProfile

  if (
    user.name &&
    !('isPlaceholder' in user && (user as { isPlaceholder?: boolean }).isPlaceholder)
  ) {
    return {
      name: user.name,
      avatarUrl: user.avatarUrl || null,
      description: user.description || null
    }
  }

  if (!user.encryptedProfile)
    return {
      name: i18n.t('common:defaults.anonymous', 'Anonymous'),
      avatarUrl: null,
      description: null
    }

  return {
    name: i18n.t('common:defaults.encrypted_user', 'Encrypted User'),
    avatarUrl: null,
    description: null
  }
}
