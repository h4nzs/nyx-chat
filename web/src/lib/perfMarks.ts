// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Local-only performance marks. Nothing here sends data over the network; the
// Playwright perf spec reads these entries from `performance.getEntriesByType`.
const PREFIX = 'nyx:'

function perfAvailable(): boolean {
  return typeof performance !== 'undefined' && typeof performance.mark === 'function'
}

export function markPerf(name: string): void {
  if (!perfAvailable()) return
  try {
    performance.mark(PREFIX + name)
  } catch {
    // Performance marks are best-effort and must never break a user flow.
  }
}

export function measurePerf(name: string, startMark: string, endMark?: string): void {
  if (!perfAvailable() || typeof performance.measure !== 'function') return
  try {
    const start = PREFIX + startMark
    if (endMark) performance.measure(PREFIX + name, start, PREFIX + endMark)
    else performance.measure(PREFIX + name, start)
  } catch {
    // Missing marks happen on unsupported engines; ignore them.
  }
}
