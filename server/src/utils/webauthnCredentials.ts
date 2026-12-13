// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// v13 requires Base64URLString; a Buffer throws input.replace and answers 500.

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

export function toBase64UrlCredentialId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (BASE64URL_RE.test(trimmed)) return trimmed;
  const converted = trimmed.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return converted.length > 0 ? converted : null;
}

export function parseCredentialTransports(raw: unknown): string[] | undefined {
  if (typeof raw !== 'string') return undefined;
  const parts = raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return parts.length > 0 ? parts : undefined;
}
