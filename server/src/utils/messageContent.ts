// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

export type StoredMessageType = 'USER' | 'SYSTEM'

export function encodeMessageContent (
  content: string | null | undefined,
  type: StoredMessageType = 'USER'
): Uint8Array<ArrayBuffer> | null {
  if (content === null || content === undefined) return null
  // Prisma Bytes needs Uint8Array<ArrayBuffer>; Buffer carries ArrayBufferLike.
  return new Uint8Array(Buffer.from(content, type === 'SYSTEM' ? 'utf8' : 'base64url'))
}

export function decodeMessageContent (
  content: Uint8Array | string | null | undefined,
  type: StoredMessageType = 'USER'
): string | null {
  if (content === null || content === undefined) return null
  if (typeof content === 'string') return content
  return Buffer.from(content).toString(type === 'SYSTEM' ? 'utf8' : 'base64url')
}
