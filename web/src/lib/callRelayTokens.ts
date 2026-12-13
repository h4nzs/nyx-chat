// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import { CALL_RELAY_TOKEN_PATTERN } from '@nyx/shared';
import { api } from './api';

const tokenByUser = new Map<string, string>();
const userByToken = new Map<string, string>();

export const isCallRelayToken = (value: unknown): value is string =>
  typeof value === 'string' && CALL_RELAY_TOKEN_PATTERN.test(value);

export function resetCallRelayTokenCache(): void {
  tokenByUser.clear();
  userByToken.clear();
}

function remember(userId: string, token: string): void {
  tokenByUser.set(userId, token);
  userByToken.set(token, userId);
}

export async function ensureCallRelayTokens(userIds: string[]): Promise<void> {
  const missing = [...new Set(userIds)].filter(
    (id) => typeof id === 'string' && id.length > 0 && !tokenByUser.has(id)
  );
  if (missing.length === 0) return;

  try {
    const res = await api<{ self?: unknown; peers?: Record<string, unknown> }>('/api/call-tokens', {
      method: 'POST',
      body: JSON.stringify({ userIds: missing }),
    });
    const peers = res?.peers ?? {};
    for (const [userId, token] of Object.entries(peers)) {
      if (isCallRelayToken(token)) remember(userId, token);
    }
  } catch (e) {
    console.warn('[CallRelay] Gagal mengambil alamat relay panggilan:', e);
  }
}

export async function callRelayTokenFor(userId: string): Promise<string | null> {
  const cached = tokenByUser.get(userId);
  if (cached) return cached;
  await ensureCallRelayTokens([userId]);
  return tokenByUser.get(userId) ?? null;
}

export async function userIdForCallRelayToken(token: unknown): Promise<string | null> {
  if (!isCallRelayToken(token)) return null;
  const cached = userByToken.get(token);
  if (cached) return cached;

  try {
    const res = await api<{ users?: Record<string, unknown> }>('/api/call-tokens/resolve', {
      method: 'POST',
      body: JSON.stringify({ tokens: [token] }),
    });
    const userId = res?.users?.[token];
    if (typeof userId === 'string' && userId.length > 0) {
      remember(userId, token);
      return userId;
    }
  } catch (e) {
    console.warn('[CallRelay] Gagal menyelesaikan alamat relay panggilan:', e);
  }
  return null;
}
