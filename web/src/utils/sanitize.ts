// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import DOMPurify from 'dompurify';

export function sanitizeText(content: unknown): string {
  if (content === null || content === undefined) return '';
  
  const str = typeof content === "string" ? content : String(content);
  
  return DOMPurify.sanitize(str, { ALLOWED_TAGS: [], ALLOWED_ATTR: [] });
}

export function sanitizeHtml(content: unknown): string {
  return sanitizeText(content);
}

export function sanitizeErrorLog(error: unknown): string {
  if (!error) return 'Unknown Error';
  
  let errorMsg = error instanceof Error ? `${error.name}: ${error.message}` : String(error);

  // Logs must not carry objects, keys or base64 payloads.
  errorMsg = errorMsg.replace(/\{[\s\S]*?\}/g, '[REDACTED_OBJECT]');
  
  errorMsg = errorMsg.replace(/\b[a-zA-Z0-9+/=_-]{32,}\b/g, '[REDACTED_KEY_OR_B64]');

  if (errorMsg.length > 200) {
    errorMsg = errorMsg.substring(0, 200) + '... [TRUNCATED]';
  }

  return errorMsg;
}