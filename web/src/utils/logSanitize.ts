// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// No DOM dependency so workers and the service worker can import the logger.
export function sanitizeErrorLog(error: unknown): string {
  if (!error) return 'Unknown Error'

  let errorMsg = error instanceof Error ? `${error.name}: ${error.message}` : String(error)

  // Logs must not carry objects, keys or base64 payloads.
  errorMsg = errorMsg.replace(/\{[\s\S]*?\}/g, '[REDACTED_OBJECT]')

  errorMsg = errorMsg.replace(/\b[a-zA-Z0-9+/=_-]{32,}\b/g, '[REDACTED_KEY_OR_B64]')

  if (errorMsg.length > 200) {
    errorMsg = errorMsg.substring(0, 200) + '... [TRUNCATED]'
  }

  return errorMsg
}
