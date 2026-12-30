// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { Message } from '@nyx/shared'
import { resolveFileMimeType } from './fileMetadata'

export const VIEW_ONCE_RETENTION_SECONDS = 14 * 24 * 60 * 60
export const VIEW_ONCE_TTL_MS = VIEW_ONCE_RETENTION_SECONDS * 1000

export type ViewOnceTerminalState = NonNullable<Message['viewOnceState']>

export function isViewOnceMediaType(fileType: unknown, fileName?: unknown): boolean {
  const mime = resolveFileMimeType(fileType, fileName)
  return mime.startsWith('image/') || mime.startsWith('video/')
}

export function isViewOnceComposerEligible(input: {
  fileType: unknown
  fileName?: unknown
  hasQuote: boolean
}): boolean {
  return !input.hasQuote && isViewOnceMediaType(input.fileType, input.fileName)
}

export function isValidIncomingViewOnce(message: Message): boolean {
  if (!message.isViewOnce) return true
  if (message.type === 'SYSTEM') return false
  if (message.repliedTo || message.repliedToId) return false
  if (message.linkPreview) return false
  if (message.content && String(message.content).trim().length > 0) return false
  if (!message.fileUrl) return false
  return isViewOnceMediaType(message.fileType, message.fileName)
}

export function isViewOnceExpired(message: Message, now = Date.now()): boolean {
  if (!message.isViewOnce) return false
  if (message.isViewed || message.viewOnceState) return false
  const created = Date.parse(message.createdAt)
  const base = Number.isFinite(created) ? created : message.sentAt
  if (typeof base !== 'number' || !Number.isFinite(base)) return false
  return now >= base + VIEW_ONCE_TTL_MS
}

export function isViewOnceUsable(message: Message, now = Date.now()): boolean {
  return (
    message.isViewOnce === true &&
    !message.isViewed &&
    !message.viewOnceState &&
    !message.isDeletedLocal &&
    !isViewOnceExpired(message, now)
  )
}

function clearedViewOnceMediaFields(): Partial<Message> {
  return {
    content: null,
    fileUrl: undefined,
    fileKey: undefined,
    fileKeyToken: undefined,
    fileName: undefined,
    fileType: undefined,
    fileSize: undefined,
    duration: undefined,
    isBlindAttachment: undefined
  }
}

export function redactViewOnceQuote(message: Message): Message {
  if (!message.isViewOnce) return message
  return {
    ...message,
    ...clearedViewOnceMediaFields(),
    repliedTo: undefined,
    repliedToId: undefined,
    linkPreview: undefined,
    reactions: []
  }
}

export function viewOnceErasedFields(state: ViewOnceTerminalState): Partial<Message> {
  return {
    ...clearedViewOnceMediaFields(),
    repliedTo: undefined,
    repliedToId: undefined,
    linkPreview: undefined,
    isDeletedLocal: false,
    ...(state === 'opened' ? { isViewed: true } : {}),
    viewOnceState: state
  }
}

export function viewOnceSenderErasedFields(): Partial<Message> {
  return {
    content: null,
    fileKey: undefined,
    fileName: undefined,
    fileType: undefined,
    fileSize: undefined,
    duration: undefined,
    isBlindAttachment: undefined
  }
}
