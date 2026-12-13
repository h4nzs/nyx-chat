// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { blockedUserTag, resolveRoutingUser, tagCandidates } from './routingIdentity.js';

export interface MembershipAccountLookup {
  userHiddenConversation: {
    findUnique(args: {
      where: { id: string };
      select: { userId: true };
    }): Promise<{ userId: string | null } | null>;
  };
}

export interface BlockedUserDb {
  blockedUser: {
    findMany(args: {
      where: Record<string, unknown>;
      select: { blockerTag: true; blockedTag: true };
      take?: number;
    }): Promise<Array<{ blockerTag: string; blockedTag: string }>>;
  };
}

export async function resolveMembershipAccount(
  db: MembershipAccountLookup,
  membershipId: string
): Promise<string | null> {
  const row = await db.userHiddenConversation.findUnique({
    where: { id: membershipId },
    select: { userId: true },
  });
  return row?.userId ? resolveRoutingUser(row.userId) : null;
}

export async function blockedPairExists(
  db: BlockedUserDb,
  userId: string,
  otherUserIds: readonly string[]
): Promise<boolean> {
  const candidates = Array.from(
    new Set(otherUserIds.filter((id) => typeof id === 'string' && id.length > 0 && id !== userId))
  );
  if (candidates.length === 0) return false;

  const myTags = await tagCandidates(userId);
  const otherTags = await Promise.all(candidates.map((id) => blockedUserTag(id)));

  const rows = await db.blockedUser.findMany({
    where: {
      OR: [
        { blockerTag: { in: otherTags }, blockedTag: { in: myTags } },
        { blockerTag: { in: myTags }, blockedTag: { in: otherTags } },
      ],
    },
    select: { blockerTag: true, blockedTag: true },
    take: 1,
  });
  return rows.length > 0;
}
