// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// Presence resolves membership to the opaque readerTag; the tag→userId map never leaves the process.

import { conversationScopedTag, openAtRest } from './atRestSecrets.js';

export interface PresenceMember {
  userId: string;
  tag: string;
}

export interface ConversationPresenceDb {
  conversation: {
    findUnique(args: {
      where: { id: string };
      select: { groupState: { select: { conversationId: true } } };
    }): Promise<{ groupState: { conversationId: string } | null } | null>;
  };
  userHiddenConversation: {
    findMany(args: {
      where: { conversationId: string };
      select: { userId: true; readerTag: true };
    }): Promise<Array<{ userId?: string | null; readerTag?: string | null }>>;
  };
  sessionKey: {
    findMany(args: {
      where: { conversationId: string };
      select: { device: { select: { userId: true } } };
    }): Promise<Array<{ device?: { userId?: string | null } | null }>>;
  };
}

// The membership table is the roster; session keys are the 1:1 fallback before a peer enrolled a token.
export async function collectPresenceMembers(
  prisma: ConversationPresenceDb,
  conversationId: string,
): Promise<PresenceMember[]> {
  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    select: { groupState: { select: { conversationId: true } } },
  });
  const [rows, sessions] = await Promise.all([
    prisma.userHiddenConversation.findMany({
      where: { conversationId },
      select: { userId: true, readerTag: true },
    }),
    // Never fall back to session keys for a group: it could resurrect a kicked member.
    conversation?.groupState == null
      ? prisma.sessionKey.findMany({
          where: { conversationId },
          select: { device: { select: { userId: true } } },
        }).catch(() => [])
      : Promise.resolve([]),
  ]);

  const byUser = new Map<string, string>();

  const opened = await Promise.all(
    rows.map(async (row) => ({ row, userId: await openAtRest(row.userId) })),
  );
  for (const { row, userId } of opened) {
    if (!userId) continue;
    byUser.set(userId, row.readerTag || conversationScopedTag(conversationId, userId));
  }

  for (const row of sessions) {
    const userId = row.device?.userId;
    if (typeof userId !== 'string' || userId.length === 0 || byUser.has(userId)) continue;
    byUser.set(userId, conversationScopedTag(conversationId, userId));
  }

  return Array.from(byUser, ([userId, tag]) => ({ userId, tag }))
    .sort((left, right) => left.userId.localeCompare(right.userId));
}
