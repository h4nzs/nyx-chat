// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// The TURN username carries identityTag, not userId.

import { createHmac } from 'node:crypto';

export const DEFAULT_TURN_TTL_SECONDS = 600;

export const MIN_TURN_TTL_SECONDS = 60;

export const MAX_TURN_TTL_SECONDS = 86_400;

export interface TurnCredential {
  username: string;
  credential: string;
  expiresAt: number;
  ttlSeconds: number;
}

export function clampTurnTtl(ttlSeconds: number | undefined | null): number {
  if (typeof ttlSeconds !== 'number' || !Number.isFinite(ttlSeconds)) return DEFAULT_TURN_TTL_SECONDS;
  const rounded = Math.floor(ttlSeconds);
  if (rounded < MIN_TURN_TTL_SECONDS) return MIN_TURN_TTL_SECONDS;
  if (rounded > MAX_TURN_TTL_SECONDS) return MAX_TURN_TTL_SECONDS;
  return rounded;
}

export function parseTurnUrls(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,\s]+/)) {
    const url = part.trim();
    if (!/^turns?:/i.test(url)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

export function mintTurnCredential(opts: {
  secret: string;
  identityTag: string;
  ttlSeconds?: number;
  nowSeconds?: number;
}): TurnCredential {
  if (!opts.secret) throw new Error('TURN static auth secret kosong');
  if (!opts.identityTag) throw new Error('TURN identity tag kosong');

  const ttlSeconds = clampTurnTtl(opts.ttlSeconds);
  const now = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  const expiresAt = now + ttlSeconds;
  const username = `${expiresAt}:${opts.identityTag}`;
  const credential = createHmac('sha1', opts.secret).update(username).digest('base64');
  return { username, credential, expiresAt, ttlSeconds };
}

export interface TurnIceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

export function buildTurnIceServers(urls: string[], credential: TurnCredential): TurnIceServer[] {
  if (urls.length === 0) return [];
  return [{ urls, username: credential.username, credential: credential.credential }];
}

export function isCoturnConfigured(secret: string | undefined | null, urls: string[]): boolean {
  return typeof secret === 'string' && secret.length > 0 && urls.length > 0;
}
