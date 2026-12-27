// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useState } from 'react'
import { resolveAvatarObjectUrl } from '@lib/encryptedAvatar'
import { createLogger } from '../lib/logger'

const logger = createLogger('hooks/useDecryptedAvatar')

// On failure the caller falls back to DefaultAvatar; ciphertext must never reach an <img>.
export function useDecryptedAvatar(
  url: string | null | undefined,
  key: string | null | undefined,
  type?: string | null
): string | undefined {
  const [resolved, setResolved] = useState<string | undefined>(() =>
    url && !key ? url : undefined
  )

  useEffect(() => {
    if (!url) {
      setResolved(undefined)
      return
    }
    if (!key) {
      setResolved(url)
      return
    }

    let active = true
    const pending = resolveAvatarObjectUrl(url, key, type)
    if (!pending) {
      setResolved(undefined)
      return
    }
    pending
      .then((objectUrl) => {
        if (active) setResolved(objectUrl)
      })
      .catch((error: unknown) => {
        logger.warn('[Avatar] Failed to decrypt group avatar', error)
        if (active) setResolved(undefined)
      })

    return () => {
      active = false
    }
  }, [url, key, type])

  return resolved
}
