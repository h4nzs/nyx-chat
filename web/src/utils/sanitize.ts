// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import DOMPurify from 'dompurify'
import { sanitizeErrorLog } from './logSanitize'

export { sanitizeErrorLog }

export function sanitizeText(content: unknown): string {
  if (content === null || content === undefined) return ''

  const str = typeof content === 'string' ? content : String(content)

  return DOMPurify.sanitize(str, { ALLOWED_TAGS: [], ALLOWED_ATTR: [] })
}

export function sanitizeHtml(content: unknown): string {
  return sanitizeText(content)
}
