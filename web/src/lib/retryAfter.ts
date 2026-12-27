// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

export const RETRY_AFTER_MIN_MS = 1000
export const RETRY_AFTER_DEFAULT_MS = 60_000

// Only delta-seconds are accepted; HTTP-date retry values fall back to the default.
export function parseRetryAfter(value: string | null | undefined): number | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const seconds = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(seconds)) return undefined
  return seconds * 1000
}

export function parseRetryAfterWithDefault(
  value: string | null | undefined,
  defaultValue: number = RETRY_AFTER_DEFAULT_MS
): number {
  const parsed = parseRetryAfter(value)
  if (parsed === undefined) return defaultValue
  return Math.max(parsed, RETRY_AFTER_MIN_MS)
}
