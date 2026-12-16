// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Sanitize user-controlled values before logging to prevent log injection.
export function sanitizeForLog(value: unknown): string {
  if (value === null || value === undefined) return ''
  // Control characters (CR/LF, ANSI 0x7F–0x9F) are the intended target of this regex.
  // The directive must sit exactly above the code line; a stacked directive shields nothing.
  return (
    String(value)
      .replace(/[\r\n]/g, '')
      // oxlint-disable-next-line no-control-regex
      .replace(/[\x00-\x1F\x7F-\x9F]/g, '')
  )
}
