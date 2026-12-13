// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

export const USERNAME_HASH_BASE64URL_LENGTH = 43;

export const USERNAME_HASH_HEX_LENGTH = 64;

export const SHARE_ID_PREFIX = 's1_';
export const SHARE_ID_BODY_LENGTH = 43;

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const HEX_RE = /^[a-f0-9]{64}$/;
const SHARE_ID_RE = /^[A-Za-z0-9_-]{43}$/;

export function isValidUsernameHash(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === USERNAME_HASH_BASE64URL_LENGTH && BASE64URL_RE.test(value)) return true;
  if (value.length === USERNAME_HASH_HEX_LENGTH && HEX_RE.test(value)) return true;
  return false;
}

export function isValidShareId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  return value.startsWith(SHARE_ID_PREFIX) &&
    value.length === SHARE_ID_PREFIX.length + SHARE_ID_BODY_LENGTH &&
    SHARE_ID_RE.test(value.slice(SHARE_ID_PREFIX.length));
}

export function isValidShareHandle(value: unknown): value is string {
  return isValidShareId(value) || isValidUsernameHash(value);
}

export function parseUsernameHashSegment(raw: string | undefined | null): string | null {
  return isValidShareHandle(raw) ? raw : null;
}

export type RecoveryIdentifierInput =
  | { kind: 'hash-id'; value: string }
  | { kind: 'username'; value: string };

export function resolveRecoveryIdentifierInput(raw: string): RecoveryIdentifierInput {
  const value = (raw ?? '').trim();
  if (isValidUsernameHash(value)) return { kind: 'hash-id', value };
  return { kind: 'username', value };
}

export function parseProfileShareLink(raw: string): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;

  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;

  const short = url.pathname.match(/^\/u\/([^/]+)\/?$/);
  if (short) {
    let segment: string;
    try {
      segment = decodeURIComponent(short[1] ?? '');
    } catch {
      return null;
    }
    return isValidShareHandle(segment) ? `?u=${encodeURIComponent(segment)}` : null;
  }

  if (/\/connect\/?$/.test(url.pathname)) {
    const u = url.searchParams.get('u');
    return typeof u === 'string' && u.length > 10 ? url.search : null;
  }

  return null;
}

export function buildUsernameLink(origin: string, hashId: string): string {
  if (!isValidShareHandle(hashId)) throw new Error('Hash ID tidak sah');
  const base = origin.replace(/\/+$/, '');
  return `${base}/u/${encodeURIComponent(hashId)}`;
}
