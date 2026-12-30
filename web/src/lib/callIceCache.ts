// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

export const ICE_CACHE_MAX_MS = 12 * 60 * 60 * 1000
const ICE_CACHE_SAFETY_MARGIN_MS = 60_000

// TURN credentials expire, so the cache must never outlive them.
export function computeIceCacheExpiry(expiresAtSeconds: number | undefined, nowMs: number): number {
  const maxExpiry = nowMs + ICE_CACHE_MAX_MS
  if (typeof expiresAtSeconds !== 'number' || !Number.isFinite(expiresAtSeconds)) {
    return maxExpiry
  }
  const safeExpiry = expiresAtSeconds * 1000 - ICE_CACHE_SAFETY_MARGIN_MS
  return Math.max(nowMs, Math.min(maxExpiry, safeExpiry))
}
