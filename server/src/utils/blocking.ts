// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 §44.23 N1] BlockedUser enforcement on send and creation.
 *
 * `BlockedUser` rows hold sealed tags (`blockerTag`, `blockedTag`), never raw
 * user ids, so a block can be enforced without the server learning who blocks
 * whom beyond the sealed pair it already stores. Both sides are compared
 * through `blockedUserTag`, which is deterministic — the same value a row was
 * written with — so a single query over two `in` lists covers every direction.
 *
 * A membership row (`UserHiddenConversation`) only stores a sealed routing
 * identity; `resolveMembershipAccount` opens it so the token-only REST send can
 * attribute a message to an account for the block check and the verified-account
 * rate-limit gate. Token-only send otherwise never resolves the account (docs/44 H).
 */

import { blockedUserTag, resolveRoutingUser, tagCandidates } from './routingIdentity.js';
// Block and message-request filtering share one pass over the target list:
// seal each id once, then run both lookups. See `deliveryRecipients.ts`.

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

/**
 * Account behind a membership row, or `null` when the row carries no sealed
 * identity (token-only legacy rows) or the value cannot be opened.
 */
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

/**
 * True when any pair between `userId` and `otherUserIds` is blocked in either
 * direction — used to refuse conversation creation before anything is written.
 * Returns no detail about which pair matched: the caller answers one error.
 */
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
