// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { Message } from '@nyx/shared'

export const MAX_PINNED_MESSAGES = 3
export const MAX_PIN_DURATION_SECONDS = 30 * 24 * 60 * 60

export const PIN_DURATION_24_HOURS = 24 * 60 * 60
export const PIN_DURATION_7_DAYS = 7 * 24 * 60 * 60
export const PIN_DURATION_30_DAYS = 30 * 24 * 60 * 60

export interface PinnedMessageEntry {
  messageId: string
  pinnedAt: number
  expiresAt: number | null
  pinnedBy: string
}

export interface PinMessagePayload {
  type: 'pin_message'
  targetMessageId: string
  pinnedAt: number
  pinDurationSeconds: number | null
}

export interface UnpinMessagePayload {
  type: 'unpin_message'
  targetMessageId: string
}

function parseJsonObject(content: string | null | undefined): Record<string, unknown> | null {
  if (!content) return null
  const trimmed = content.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

function isValidMessageId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
}

export function isValidPinDurationSeconds(value: unknown): value is number | null {
  if (value === null) return true
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= MAX_PIN_DURATION_SECONDS
  )
}

export function pinExpiresAt(pinnedAt: number, pinDurationSeconds: number | null): number | null {
  if (pinDurationSeconds === null) return null
  return pinnedAt + pinDurationSeconds * 1000
}

export function isPinExpired(entry: PinnedMessageEntry, now = Date.now()): boolean {
  return entry.expiresAt !== null && entry.expiresAt <= now
}

export function parsePinMessagePayload(
  content: string | null | undefined
): PinMessagePayload | null {
  const data = parseJsonObject(content)
  if (!data || data.type !== 'pin_message') return null
  if (!isValidMessageId(data.targetMessageId)) return null
  if (typeof data.pinnedAt !== 'number' || !Number.isFinite(data.pinnedAt) || data.pinnedAt <= 0) {
    return null
  }
  if (!isValidPinDurationSeconds(data.pinDurationSeconds)) return null
  return {
    type: 'pin_message',
    targetMessageId: data.targetMessageId,
    pinnedAt: Math.floor(data.pinnedAt),
    pinDurationSeconds: data.pinDurationSeconds
  }
}

export function parseUnpinMessagePayload(
  content: string | null | undefined
): UnpinMessagePayload | null {
  const data = parseJsonObject(content)
  if (!data || data.type !== 'unpin_message') return null
  if (!isValidMessageId(data.targetMessageId)) return null
  return { type: 'unpin_message', targetMessageId: data.targetMessageId }
}

export function buildPinMessagePayload(
  targetMessageId: string,
  pinnedAt: number,
  pinDurationSeconds: number | null
): string {
  const payload: PinMessagePayload = {
    type: 'pin_message',
    targetMessageId,
    pinnedAt,
    pinDurationSeconds
  }
  return JSON.stringify(payload)
}

export function buildUnpinMessagePayload(targetMessageId: string): string {
  const payload: UnpinMessagePayload = { type: 'unpin_message', targetMessageId }
  return JSON.stringify(payload)
}

export function pruneExpiredPins(
  entries: readonly PinnedMessageEntry[],
  now = Date.now()
): PinnedMessageEntry[] {
  const next = entries.filter((entry) => !isPinExpired(entry, now))
  return next.length === entries.length ? (entries as PinnedMessageEntry[]) : next
}

function sanitizeEntry(raw: unknown): PinnedMessageEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const entry = raw as Record<string, unknown>
  if (!isValidMessageId(entry.messageId)) return null
  if (
    typeof entry.pinnedAt !== 'number' ||
    !Number.isFinite(entry.pinnedAt) ||
    entry.pinnedAt <= 0
  ) {
    return null
  }
  if (typeof entry.pinnedBy !== 'string' || entry.pinnedBy.length === 0) return null
  if (
    entry.expiresAt !== null &&
    (typeof entry.expiresAt !== 'number' || !Number.isFinite(entry.expiresAt))
  ) {
    return null
  }
  return {
    messageId: entry.messageId,
    pinnedAt: Math.floor(entry.pinnedAt),
    expiresAt: entry.expiresAt,
    pinnedBy: entry.pinnedBy
  }
}

export function clampPinnedEntries(entries: readonly PinnedMessageEntry[]): PinnedMessageEntry[] {
  return [...entries]
    .sort((a, b) => a.pinnedAt - b.pinnedAt)
    .slice(Math.max(0, entries.length - MAX_PINNED_MESSAGES))
}

export function applyPinEntry(
  entries: readonly PinnedMessageEntry[],
  entry: PinnedMessageEntry,
  now = Date.now()
): PinnedMessageEntry[] {
  const active = pruneExpiredPins(entries, now)
  const existing = active.find((item) => item.messageId === entry.messageId)
  if (existing && existing.pinnedAt >= entry.pinnedAt) return active
  const next = active.filter((item) => item.messageId !== entry.messageId)
  next.push(entry)
  return clampPinnedEntries(next)
}

export function removePinEntry(
  entries: readonly PinnedMessageEntry[],
  messageId: string
): PinnedMessageEntry[] {
  const next = entries.filter((entry) => entry.messageId !== messageId)
  return next.length === entries.length ? (entries as PinnedMessageEntry[]) : next
}

export function findActivePin(
  entries: readonly PinnedMessageEntry[] | undefined,
  messageId: string,
  now = Date.now()
): PinnedMessageEntry | undefined {
  return entries?.find((entry) => entry.messageId === messageId && !isPinExpired(entry, now))
}

export function pinnedMessagePreviewText(
  message: Message | undefined,
  t: (key: string, options?: Record<string, unknown>) => string
): string {
  if (!message) return t('pinned.missing')
  if (message.poll) return t('pinned.poll', { question: message.poll.question })
  if (message.isViewOnce) return t('pinned.view_once')
  if (message.duration) return t('pinned.voice')
  if (message.fileName) return message.fileName
  if (message.fileUrl) return t('pinned.file')
  return message.content || ''
}

export function normalizePinnedEntriesByConversation(
  raw: unknown
): Record<string, PinnedMessageEntry[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, PinnedMessageEntry[]> = {}
  for (const [conversationId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!conversationId || !Array.isArray(value)) continue
    const entries = value
      .map(sanitizeEntry)
      .filter((entry): entry is PinnedMessageEntry => entry !== null)
    if (entries.length === 0) continue
    out[conversationId] = clampPinnedEntries(entries)
  }
  return out
}
