// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// Strip senderId from v2 metadata: readers verify the signature over ct only.
export function sanitizeGroupMetadataBlob<T extends string | null | undefined>(blob: T): T {
  if (typeof blob !== 'string' || blob.length === 0) return blob
  if (!blob.includes('"senderId"')) return blob

  try {
    const parsed = JSON.parse(blob) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== 'object') return blob
    if (parsed.v !== 2 || parsed.kind !== 'group_metadata') return blob
    if (!('senderId' in parsed)) return blob

    delete parsed.senderId
    return JSON.stringify(parsed) as T
  } catch {
    return blob
  }
}
