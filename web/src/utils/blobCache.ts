// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

type BlobUrl = string
type FileKey = string

const blobCache = new Map<FileKey, BlobUrl>()

export function getCachedBlobUrl(fileKey: FileKey): BlobUrl | undefined {
  if (!fileKey) return undefined
  return blobCache.get(fileKey)
}

export function setCachedBlobUrl(fileKey: FileKey, url: BlobUrl): void {
  if (!fileKey || !url) return

  const existing = blobCache.get(fileKey)
  if (existing && existing !== url) {
    if (existing.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(existing)
      } catch {}
    }
  }

  blobCache.set(fileKey, url)
}

export function deleteCachedBlobUrl(fileKey: FileKey): void {
  if (!fileKey) return
  const existing = blobCache.get(fileKey)
  if (!existing) return
  blobCache.delete(fileKey)
  if (existing.startsWith('blob:')) {
    try {
      URL.revokeObjectURL(existing)
    } catch {}
  }
}

export function clearBlobCache(): void {
  for (const url of blobCache.values()) {
    if (url.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(url)
      } catch {}
    }
  }
  blobCache.clear()
}

if (import.meta.env.DEV) {
  window._nyxBlobCache = blobCache
}
