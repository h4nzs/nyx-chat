// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// The push payload carries no conversation id; the mapping lives in Redis.

import { randomBytes } from 'node:crypto';
import { identityTag } from './redisIdentity.js';

export const PUSH_LINK_TTL_SECONDS = 24 * 60 * 60;

const PREFIX = 'push:link:';

export interface PushLinkStore {
  set(key: string, value: string, options: { EX: number }): Promise<unknown>;
  get(key: string): Promise<string | null>;
}

export function pushLinkKey(token: string): string {
  return `${PREFIX}${token}`;
}

export async function createPushLinkToken(
  store: PushLinkStore,
  opts: { userId: string; subscriptionId: string; conversationId: string }
): Promise<string | null> {
  const token = randomBytes(32).toString('base64url');
  try {
    await store.set(
      pushLinkKey(token),
      JSON.stringify({
        userTag: identityTag(opts.userId),
        subscriptionId: opts.subscriptionId,
        conversationId: opts.conversationId,
      }),
      { EX: PUSH_LINK_TTL_SECONDS }
    );
    return token;
  } catch {
    return null;
  }
}

export async function resolvePushLinkToken(
  store: PushLinkStore,
  opts: { token: string; userId: string }
): Promise<string | null> {
  const { token, userId } = opts;
  if (typeof token !== 'string' || token.length < 16 || token.length > 128) return null;
  if (typeof userId !== 'string' || userId.length === 0) return null;

  try {
    const raw = await store.get(pushLinkKey(token));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      userTag?: unknown;
      subscriptionId?: unknown;
      conversationId?: unknown;
    };
    if (parsed.userTag !== identityTag(userId)) return null;
    return typeof parsed.conversationId === 'string' ? parsed.conversationId : null;
  } catch {
    return null;
  }
}
