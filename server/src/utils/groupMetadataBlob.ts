// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Only the signed v2 envelope is a valid stored blob; anything else breaks new logins.
export function isValidGroupMetadataEnvelope(blob: string): boolean {
  try {
    const parsed = JSON.parse(blob) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    return (
      parsed.v === 2 &&
      parsed.kind === 'group_metadata' &&
      parsed.sigV === 2 &&
      typeof parsed.chainId === 'string' &&
      parsed.chainId.length > 0 &&
      typeof parsed.ct === 'string' &&
      parsed.ct.length > 0 &&
      typeof parsed.signature === 'string' &&
      parsed.signature.length > 0 &&
      typeof parsed.senderDeviceKey === 'string' &&
      parsed.senderDeviceKey.length > 0 &&
      typeof parsed.senderKeyId === 'string' &&
      parsed.senderKeyId.length > 0
    )
  } catch {
    return false
  }
}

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
