// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// senderId is sealed at rest; readers must open it before comparing or sending.

import { openAtRest, sealAtRest } from './atRestSecrets.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUsableSenderPseudonym(value: unknown, userId: string): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 128) return false
  if (trimmed === userId) return false
  return !UUID_RE.test(trimmed)
}

export async function senderIdForStorage(input: {
  isGroup: boolean
  userId?: string | null
  senderPseudonym?: unknown
}): Promise<string | null> {
  if (!input.isGroup) return null
  const userId = input.userId ?? ''
  if (isUsableSenderPseudonym(input.senderPseudonym, userId)) {
    return input.senderPseudonym.trim()
  }
  // Token-only send stores null; the account behind the token is not resolved.
  return userId ? sealAtRest(userId) : null
}

export async function openSenderId(stored: string | null | undefined): Promise<string | null> {
  if (!stored) return null
  return (await openAtRest(stored)) ?? stored
}

// Device ids inside SYSTEM content are sealed; public keys are not.
const SYSTEM_DEVICE_FIELDS = ['targetDeviceKey', 'targetIdentityKey'] as const

async function transformSystemContent(
  content: string,
  transform: (value: string) => Promise<string>
): Promise<string> {
  let touched = false
  for (const field of SYSTEM_DEVICE_FIELDS) {
    if (!content.includes(`"${field}"`)) continue
    touched = true
    break
  }
  if (!touched) return content

  try {
    const parsed = JSON.parse(content) as Record<string, unknown>
    let changed = false
    for (const field of SYSTEM_DEVICE_FIELDS) {
      const value = parsed[field]
      if (typeof value !== 'string' || value.length === 0) continue
      const next = await transform(value)
      if (next !== value) {
        parsed[field] = next
        changed = true
      }
    }
    return changed ? JSON.stringify(parsed) : content
  } catch {
    return content
  }
}

export async function sealSystemContentDeviceKeys(content: string): Promise<string> {
  return transformSystemContent(content, (value) => sealAtRest(value))
}

export async function openSystemContentDeviceKeys(content: string): Promise<string> {
  return transformSystemContent(content, async (value) => (await openAtRest(value)) ?? value)
}

export interface SealedMessageFields {
  senderId?: string | null
  sessionId?: string | null
  content?: string | Uint8Array | null
  type?: string | null
}

export async function openMessageForClient<T extends SealedMessageFields>(msg: T): Promise<T> {
  const senderId = typeof msg.senderId === 'string'
    ? (await openAtRest(msg.senderId)) ?? msg.senderId
    : msg.senderId
  const sessionId = typeof msg.sessionId === 'string'
    ? (await openAtRest(msg.sessionId)) ?? msg.sessionId
    : msg.sessionId
  let content: string | Uint8Array | null | undefined = msg.content
  if (typeof content === 'string') {
    content = await openSystemContentDeviceKeys(content)
  } else if (content && msg.type === 'SYSTEM') {
    content = await openSystemContentDeviceKeys(Buffer.from(content).toString('utf8'))
  }

  if (senderId === msg.senderId && sessionId === msg.sessionId && content === msg.content) return msg
  return { ...msg, senderId, sessionId, content } as T
}
