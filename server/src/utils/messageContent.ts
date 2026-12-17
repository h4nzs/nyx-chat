// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Message content is stored as UTF-8 bytes in `bytea` instead of a Prisma text
 * column. USER messages are JSON envelopes (DR/group header + base64url
 * ciphertext), not bare base64url, so both types must round-trip as UTF-8.
 */
export type StoredMessageType = 'USER' | 'SYSTEM'

export function encodeMessageContent(
  content: string | null | undefined,
  type: StoredMessageType = 'USER'
): Uint8Array<ArrayBuffer> | null {
  if (content === null || content === undefined) return null
  void type
  // Prisma Bytes needs Uint8Array<ArrayBuffer>; Buffer carries ArrayBufferLike.
  return new Uint8Array(Buffer.from(content, 'utf8'))
}

export function decodeMessageContent(
  content: Uint8Array | string | null | undefined,
  type: StoredMessageType = 'USER'
): string | null {
  if (content === null || content === undefined) return null
  void type
  if (typeof content === 'string') return content
  return Buffer.from(content).toString('utf8')
}
