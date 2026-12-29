// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { LIMITS } from '@nyx/shared'
import { decryptFile, encryptFileViaWorker } from '@utils/crypto'
import { sanitizeImage } from './imageSanitizer'
import { uploadToR2 } from './r2'
import { maxCiphertextBytesForFileSize, fetchEncryptedBlob } from './encryptedDownload'
import { resolveFileMimeType } from './fileMetadata'
import { releaseOpfsTempBlob } from './opfsStorage'

export interface EncryptedAvatar {
  url: string
  key: string
  type: string
}

export async function uploadEncryptedAvatar(
  file: File,
  folder: 'avatars' | 'groups'
): Promise<EncryptedAvatar> {
  const clean = await sanitizeImage(file, { maxWidthOrHeight: 384, maxSizeMB: 0.35 })
  const { encryptedBlob, key } = await encryptFileViaWorker(clean)
  const url = await uploadToR2(encryptedBlob, folder)
  return { url, key, type: clean.type || 'image/jpeg' }
}

const objectUrlCache = new Map<string, Promise<string>>()

export function resolveAvatarObjectUrl(
  url: string | null | undefined,
  key: string | null | undefined,
  type?: string | null
): Promise<string> | null {
  if (!url) return null
  if (!key) return Promise.resolve(url)
  if (url.startsWith('blob:')) return Promise.resolve(url)

  const cacheKey = `${url}\n${key}`
  const cached = objectUrlCache.get(cacheKey)
  if (cached) return cached

  const pending = (async () => {
    const encryptedBlob = await fetchEncryptedBlob(url, {
      maxBytes: maxCiphertextBytesForFileSize(LIMITS.FILE_UPLOAD.AVATAR)
    }).catch((error) => {
      if (error instanceof Error && error.message.includes('status: 404')) {
        throw new Error('AVATAR_FETCH_FAILED_404')
      }
      throw error
    })
    try {
      const decrypted = await decryptFile(
        encryptedBlob,
        key,
        resolveFileMimeType(type || 'image/jpeg')
      )
      return URL.createObjectURL(decrypted)
    } finally {
      await releaseOpfsTempBlob(encryptedBlob).catch(() => {})
    }
  })()

  objectUrlCache.set(cacheKey, pending)
  pending.catch(() => objectUrlCache.delete(cacheKey))
  return pending
}
