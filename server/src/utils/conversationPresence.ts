// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * Conversation-scoped presence membership.
 *
 * Presence and typing no longer resolve an account: the caller is a membership
 * token and every member is identified by the opaque `readerTag` already stored
 * on `UserHiddenConversation`. This module only builds the local tag→userId map
 * the UI needs to paint a name; the map never enters Redis or a relay payload.
 */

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

/**
 * All members that can be present in a conversation.
 *
 * `UserHiddenConversation` is the authoritative token-first roster. A 1:1 peer
 * may not have enrolled a token yet, so session keys are the fallback the old
 * presence path also used. Tags are conversation-scoped, so the same account in
 * two conversations yields two unlinkable values.
 */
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
    // A group roster is the membership table; falling back to old session keys
    // there could resurrect a kicked member. Only 1:1 needs the session-key
    // fallback before the peer has enrolled a token.
    conversation?.groupState == null
      ? prisma.sessionKey.findMany({
          where: { conversationId },
          select: { device: { select: { userId: true } } },
        }).catch(() => [])
      : Promise.resolve([]),
  ]);

  const byUser = new Map<string, string>();

  // Open every sealed id in parallel: one sequential await per member made a
  // presence snapshot cost a full roster's worth of round trips.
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
