// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/28 Tier 1.2 — D2 follow-up] Routing identity for `UserHiddenConversation`.
 *
 * The `UserHiddenConversation.userId` column stores the **real userId** of every
 * member that sends a delivery token. The server uses it only for routing
 * (push, sweeper, profile broadcast, kick/leave) — never for discovery — but in
 * a DUMP it is a membership list: who is in which group, and when.
 *
 * Fix: the value is **sealed** (deterministic AEAD with a key from
 * `NYX_AT_REST_PEPPER`). Consequences:
 *   - the server can still read it back (routing works as before),
 *   - a DB dump alone does not reveal membership (the pepper is required),
 *   - deterministic → lookup/upsert can still use the `[userId, conversationId]` index,
 *   - different per value → no hash can be reversed or enumerated.
 *
 * Every write must go through `upsertMembership`/`deleteMembership` in this file
 * so sealing stays consistent.
 */

import { conversationScopedTag, openAtRest, sealAtRest } from './atRestSecrets.js'
import { evaluateMemberToken, hashGroupToken, memberTokenExpiry } from './groupTokens.js'

/** Canonical value for the routing column (deterministic, active seal key). */
export function routingIdentity(userId: string): Promise<string> {
  return sealAtRest(userId)
}

/**
 * Canonical lookup value — ONE value (the active key), not a candidate list.
 *
 * [docs/43 §43.3.3] Since the single at-rest format there are no rows under an
 * old key left to search. The array is kept only because callers use the query
 * shape `{ in: … }`; it always holds one value.
 */
export async function routingCandidates(userId: string): Promise<string[]> {
  return [await routingIdentity(userId)]
}

/**
 * Take a sealed value and return the original userId. Null when empty or broken.
 * [2026-10 legacy purge] The plaintext fallback is gone.
 */
export async function resolveRoutingUser(stored: string | null | undefined): Promise<string | null> {
  if (!stored) return null
  return openAtRest(stored)
}

/**
 * Minimal Prisma client shape (`method()` style, so it is bivariant → a real
 * PrismaClient stays assignable through a cast at the call site).
 */
/**
 * Opaque per-membership tag (docs/44 §44.16.3). It is the same peppered
 * conversation-scoped tag the receipt/view-once readers already derive, so a
 * token request and an account request for the same member name one value.
 * Never sent to a client.
 */
function readerTagFor(conversationId: string, userId: string): string {
  return conversationScopedTag(conversationId, userId);
}

export interface MembershipPrisma extends MembershipLookup {
  userHiddenConversation: MembershipLookup['userHiddenConversation'] & {
    update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<unknown>;
    create(args: {
      data: {
        userId: string
        conversationId: string
        tokenHash: string
        tokenEpoch: number
        readerTag: string
        verifiedByTarget?: boolean
        expiresAt: Date
      };
    }): Promise<unknown>;
    deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>;
  };
}

/**
 * The minimal slice membership reads need (no writes).
 * Split out so authorization paths (`utils/groupAccess.ts`) can share the same
 * helper without accepting the write contract — one implementation of the
 * sealed routing lookup for every caller.
 */
export interface MembershipLookup {
  userHiddenConversation: {
    findFirst(args: {
      where: Record<string, unknown>;
      select: { id?: boolean; tokenHash?: boolean; tokenEpoch?: boolean; expiresAt?: boolean };
    }): Promise<{ id?: string; tokenHash?: string; tokenEpoch?: number; expiresAt?: Date } | null>;
  };
}

/** Minimal Prisma for batch membership writes (one findMany + bulk writes). */
export interface MembershipBatchPrisma extends MembershipPrisma {
  userHiddenConversation: MembershipPrisma['userHiddenConversation'] & {
    findMany(args: {
      where: Record<string, unknown>;
      select: { id: true; userId: true; tokenHash: true };
    }): Promise<Array<{ id: string; userId: string | null; tokenHash: string }>>;
    createMany(args: {
      data: Array<{
        userId: string;
        conversationId: string;
        tokenHash: string;
        tokenEpoch: number;
        readerTag: string;
        verifiedByTarget?: boolean;
        expiresAt: Date;
      }>;
      skipDuplicates?: boolean;
    }): Promise<{ count: number }>;
    updateMany(args: {
      where: { id: { in: string[] } };
      data: { expiresAt: Date };
    }): Promise<{ count: number }>;
  };
}

/**
 * [docs/44 §44.16] A member registers a token it minted itself.
 *
 * Groups keep creator-issued tokens (they travel inside the encrypted
 * metadata), but a 1:1 conversation has no metadata channel, so each side
 * mints its own token and enrolls the hash here once. The call is
 * account-authenticated, which is the only point where the server learns the
 * (account, conversation) pair — the same pair it already learns when the
 * conversation is created.
 *
 * The epoch is left untouched: a group client that enrolled itself would
 * otherwise diverge from the epoch inside its metadata. Returns `null` when
 * the caller holds no membership row, so the route can answer 404.
 */
export interface MembershipTokenEnrollDb {
  userHiddenConversation: {
    findFirst(args: {
      where: { conversationId: string; userId: { in: string[] } }
      select: {
        id?: true
        tokenEpoch?: true
        tokenHash?: true
        conversation?: { select: { groupState: { select: { conversationId: true } } } }
      }
    }): Promise<{
      id: string
      tokenEpoch: number
      tokenHash?: string
      conversation?: { groupState: { conversationId: string } | null } | null
    } | null>
    update(args: {
      where: { id: string }
      data: { tokenHash?: string; expiresAt?: Date; verifiedByTarget?: boolean }
    }): Promise<unknown>
  }
}

export async function membershipTokenEpoch(
  prisma: MembershipTokenEnrollDb,
  input: { userId: string; conversationId: string },
): Promise<{ tokenEpoch: number } | null> {
  const candidates = await routingCandidates(input.userId)
  const existing = await prisma.userHiddenConversation.findFirst({
    where: { conversationId: input.conversationId, userId: { in: candidates } },
    select: { id: true, tokenEpoch: true },
  })
  return existing ? { tokenEpoch: existing.tokenEpoch } : null
}

export async function enrollMembershipToken(
  prisma: MembershipTokenEnrollDb,
  input: { userId: string; conversationId: string; token: string },
): Promise<{ tokenEpoch: number; isGroup: boolean; verified: boolean } | null> {
  const candidates = await routingCandidates(input.userId)
  const existing = await prisma.userHiddenConversation.findFirst({
    where: { conversationId: input.conversationId, userId: { in: candidates } },
    select: { id: true, tokenEpoch: true, tokenHash: true, conversation: { select: { groupState: { select: { conversationId: true } } } } },
  })
  if (!existing?.id) return null
  const isGroup = existing.conversation?.groupState != null

  // A group token is creator-issued inside the encrypted metadata. Replacing
  // the row hash with a self-minted token would make the member's own metadata
  // token stop resolving, so it must be rejected (the caller returns 409).
  //
  // Enrolling the token the member was given IS the proof that the target, not
  // the inviter, holds it: the route is account-authenticated, so the row now
  // belongs to the account that presented the token (docs/44 §44.16.9). A
  // token that does not match the row proves nothing and changes nothing.
  if (isGroup) {
    if (hashGroupToken(input.token) !== existing.tokenHash) {
      return { tokenEpoch: existing.tokenEpoch, isGroup: true, verified: false }
    }
    await prisma.userHiddenConversation.update({
      where: { id: existing.id },
      data: { verifiedByTarget: true },
    })
    return { tokenEpoch: existing.tokenEpoch, isGroup: true, verified: true }
  }

  await prisma.userHiddenConversation.update({
    where: { id: existing.id },
    data: {
      tokenHash: hashGroupToken(input.token),
      expiresAt: memberTokenExpiry(),
      // The target just proved it holds this token.
      verifiedByTarget: true,
    },
  })
  return { tokenEpoch: existing.tokenEpoch, isGroup: false, verified: true }
}

/**
 * [review 2026-12-11] Revoke every conversation token of an account.
 *
 * `logout-all` cannot reach a REST request that carries no account credential,
 * so it bumps the epoch of every 1:1 membership row instead. A device that still
 * holds a sealed token now answers `TOKEN_EPOCH_STALE` and can only recover
 * through the account-authenticated epoch lookup; a revoked device has no JWT
 * and stays locked out. Devices that are still signed in re-sync on their next
 * request.
 *
 * Group rows are skipped on purpose: their `tokenEpoch` is the group's key
 * epoch (`groupState.groupEpoch`), not a per-device counter. Bumping it would
 * make `/api/groups/sync` mark the whole account stale with no account-level
 * path to repair it. Group access is governed by kick and the periodic
 * rotation.
 */
export interface MembershipRevokeDb {
  userHiddenConversation: {
    updateMany(args: {
      where: {
        userId: { in: string[] }
        conversation: { groupState: { is: null } }
      };
      data: { tokenEpoch: { increment: number } };
    }): Promise<{ count: number }>;
  };
}

export async function revokeConversationTokens(
  prisma: MembershipRevokeDb,
  userId: string,
): Promise<number> {
  const candidates = await routingCandidates(userId)
  const result = await prisma.userHiddenConversation.updateMany({
    where: {
      userId: { in: candidates },
      // A group row's epoch belongs to the group key, not to this device.
      conversation: { groupState: { is: null } },
    },
    data: { tokenEpoch: { increment: 1 } },
  })
  return result.count
}

/**
 * Upsert a membership row (conversation + member token) for one user.
 *
 * [docs/37 §37.3.1] The raw token is NOT stored: only `tokenHash` (SHA-256) plus
 * epoch and expiry are written. The caller still sends the raw token because the
 * client holds it, but the DB value cannot be reused to join a sync (a DB dump
 * alone is not enough).
 *
 * Uses findFirst + the canonical value (not a compound-unique upsert) so an
 * existing row is upgraded in place instead of duplicated — `tokenHash` is
 * unique, so a duplicate would fail without a clear trace.
 *
 * `createOnly` is used by the message path: `targetDeliveryTokens` from a client
 * are invitations for new members, **not** authority to rotate a token. Without
 * this flag any sender (or a client with stale epoch state) could overwrite
 * another member's token and drop them out of group sync/mailbox.
 */
export async function upsertMembership(
  prisma: MembershipPrisma,
  input: {
    userId: string
    conversationId: string
    token: string
    tokenEpoch?: number
    expiresAt?: Date
    createOnly?: boolean
    /** True only when the target itself supplied the token. */
    verifiedByTarget?: boolean
  }
): Promise<void> {
  const candidates = await routingCandidates(input.userId)
  const existing = await prisma.userHiddenConversation.findFirst({
    where: { conversationId: input.conversationId, userId: { in: candidates } },
    select: { id: true, tokenHash: true },
  })

  const tokenHash = hashGroupToken(input.token)
  const tokenEpoch = input.tokenEpoch ?? 0
  const expiresAt = input.expiresAt ?? memberTokenExpiry()

  if (existing?.id) {
    if (input.createOnly) {
      // A message token must not replace a member's token. But the SAME token
      // still has to extend expiry, otherwise a long-offline member loses the
      // group even while it is active (sliding member token).
      if (existing.tokenHash === tokenHash) {
        await prisma.userHiddenConversation.update({
          where: { id: existing.id },
          data: { expiresAt, readerTag: readerTagFor(input.conversationId, input.userId) },
        })
      }
      return
    }
    await prisma.userHiddenConversation.update({
      where: { id: existing.id },
      data: {
        tokenHash,
        tokenEpoch,
        expiresAt,
        readerTag: readerTagFor(input.conversationId, input.userId),
        // Raise-only: a rotation can prove a row, never un-prove it.
        ...(input.verifiedByTarget === true ? { verifiedByTarget: true } : {}),
      },
    })
    return
  }

  await prisma.userHiddenConversation.create({
    data: {
      userId: candidates[0]!,
      conversationId: input.conversationId,
      tokenHash,
      tokenEpoch,
      readerTag: readerTagFor(input.conversationId, input.userId),
      verifiedByTarget: input.verifiedByTarget === true,
      expiresAt,
    },
  })
}

/**
 * Write many membership rows in a few queries instead of two per member. Used by
 * the create/invite path so a 500-member group does not exhaust Prisma's
 * interactive transaction timeout (5 seconds by default).
 *
 * `createOnly` semantics match `upsertMembership`: a different token does not
 * overwrite the old row, the same token extends expiry; without `createOnly` the
 * old row is rotated.
 */
export async function upsertMemberships(
  prisma: MembershipBatchPrisma,
  conversationId: string,
  inputs: Array<{ userId: string; token: string; tokenEpoch?: number; verifiedByTarget?: boolean }>,
  options: { createOnly?: boolean; expiresAt?: Date } = {}
): Promise<{ created: number; extended: number; updated: number; skipped: number }> {
  const expiresAt = options.expiresAt ?? memberTokenExpiry()
  const unique = new Map(inputs.map((input) => [input.userId, input]))
  const prepared = await Promise.all(Array.from(unique.values()).map(async (input) => ({
    ...input,
    candidates: await routingCandidates(input.userId),
    tokenHash: hashGroupToken(input.token),
  })))
  if (prepared.length === 0) return { created: 0, extended: 0, updated: 0, skipped: 0 }

  const existing = await prisma.userHiddenConversation.findMany({
    where: {
      conversationId,
      userId: { in: prepared.flatMap((item) => item.candidates) },
    },
    select: { id: true, userId: true, tokenHash: true },
  })
  const byRoutingId = new Map<string, { id: string; tokenHash: string }>()
  for (const row of existing) {
    if (row.userId) byRoutingId.set(row.userId, { id: row.id, tokenHash: row.tokenHash })
  }

  const toCreate: Array<{
    userId: string; conversationId: string; tokenHash: string; tokenEpoch: number;
    readerTag: string; verifiedByTarget: boolean; expiresAt: Date;
  }> = []
  const extendIds: string[] = []
  const toRotate: Array<{ id: string; tokenHash: string; tokenEpoch: number; readerTag: string }> = []
  let skipped = 0

  for (const item of prepared) {
    const row = item.candidates.map((candidate) => byRoutingId.get(candidate)).find(Boolean)
    if (!row) {
      toCreate.push({
        userId: item.candidates[0]!,
        conversationId,
        tokenHash: item.tokenHash,
        tokenEpoch: item.tokenEpoch ?? 0,
        readerTag: readerTagFor(conversationId, item.userId),
        verifiedByTarget: item.verifiedByTarget === true,
        expiresAt,
      })
      continue
    }
    if (options.createOnly) {
      if (row.tokenHash === item.tokenHash) extendIds.push(row.id)
      else skipped += 1
      continue
    }
    toRotate.push({
      id: row.id,
      tokenHash: item.tokenHash,
      tokenEpoch: item.tokenEpoch ?? 0,
      readerTag: readerTagFor(conversationId, item.userId),
    })
  }

  if (toCreate.length > 0) {
    // Two parallel requests can both see "no row yet" and try to create the same
    // row. Without `skipDuplicates` one unique conflict fails the whole batch;
    // with it the behaviour matches a per-member `upsert` (also idempotent).
    await prisma.userHiddenConversation.createMany({ data: toCreate, skipDuplicates: true })
  }
  if (extendIds.length > 0) {
    await prisma.userHiddenConversation.updateMany({
      where: { id: { in: extendIds } },
      data: { expiresAt },
    })
  }
  for (const row of toRotate) {
    await prisma.userHiddenConversation.update({
      where: { id: row.id },
      data: {
        tokenHash: row.tokenHash,
        tokenEpoch: row.tokenEpoch,
        expiresAt,
        readerTag: row.readerTag,
      },
    })
  }

  return { created: toCreate.length, extended: extendIds.length, updated: toRotate.length, skipped }
}

/**
 * [AUDIT 2026-10-31 — F-02] Filter a userId list down to those that actually
 * hold a membership row in this conversation.
 *
 * Used by realtime paths (`group:fulfilled_key` / `metadata:updated`) so a
 * client cannot choose notification targets freely. One query for every
 * candidate (not N queries): the column value is sealed, so each user's
 * candidate is computed first and then matched against the returned rows.
 */
export interface ConversationMembershipLookup {
  userHiddenConversation: {
    findMany(args: {
      where: Record<string, unknown>;
      select: { userId?: boolean };
    }): Promise<Array<{ userId?: string | null }>>;
  };
}

export async function filterConversationMembers(
  prisma: ConversationMembershipLookup,
  conversationId: string,
  userIds: unknown[],
  /**
   * `verifiedOnly` returns only rows the target itself proved by using its
   * token. Callers that treat a row as proof of participation must set it;
   * notification targeting may include invite-created rows.
   */
  options: { verifiedOnly?: boolean } = {}
): Promise<string[]> {
  const wanted = Array.from(new Set(
    userIds.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 64)
  ));
  if (wanted.length === 0) return [];

  const candidateToUser = new Map<string, string>();
  for (const userId of wanted) {
    for (const candidate of await routingCandidates(userId)) {
      candidateToUser.set(candidate, userId);
    }
  }
  if (candidateToUser.size === 0) return [];

  const rows = await prisma.userHiddenConversation.findMany({
    where: {
      conversationId,
      userId: { in: Array.from(candidateToUser.keys()) },
      ...(options.verifiedOnly === true ? { verifiedByTarget: true } : {}),
    },
    select: { userId: true },
  });

  const allowed = new Set<string>();
  for (const row of rows) {
    if (typeof row.userId !== 'string') continue;
    const userId = candidateToUser.get(row.userId) ?? await resolveRoutingUser(row.userId);
    if (userId && wanted.includes(userId)) allowed.add(userId);
  }
  return wanted.filter((userId) => allowed.has(userId));
}

/**
 * Check ownership of a membership row (leave without a group token).
 *
 * [AUDIT PASS 2 — N-03] `requireFresh` rejects a row whose token is already dead:
 * epoch mismatch (kick/rotation) or expiry past the grace window — the same rule
 * as `/api/groups/*` (`evaluateMemberToken`). The SYSTEM-row write gate uses it
 * so an old member whose row has not been GCed cannot insert a key envelope into
 * the group. The "does the row exist" read (leave) keeps the old mode so a user
 * with a stale token can still get out.
 */
export async function findMembership(
  prisma: MembershipLookup,
  input: { userId: string; conversationId: string },
  options?: { requireFresh?: boolean; groupEpoch?: number }
): Promise<boolean> {
  const candidates = await routingCandidates(input.userId)
  const row = await prisma.userHiddenConversation.findFirst({
    where: { userId: { in: candidates }, conversationId: input.conversationId },
    select: options?.requireFresh
      ? { id: true, tokenEpoch: true, expiresAt: true }
      : { id: true },
  })
  if (row === null) return false
  if (!options?.requireFresh) return true

  const tokenEpoch = row.tokenEpoch
  const expiresAt = row.expiresAt
  if (typeof tokenEpoch !== 'number' || !expiresAt) return false
  return evaluateMemberToken({ tokenEpoch, expiresAt }, options.groupEpoch ?? 0) !== 'stale'
}

/**
 * [docs/28 D8] `Story` author tag — the same alias as routingIdentity so the
 * intent reads at the call site (deterministic seal, reversible by the server).
 */
export const storyAuthorTag = routingIdentity

/**
 * [docs/43 §43.3.3] Tag candidates for `Story.authorTag` and `BlockedUser`:
 * one deterministic value under the active key, like routing identity.
 */
export const tagCandidates = routingCandidates

/** [docs/28 D9] Identity tag for the `blockerTag`/`blockedTag` columns. */
export const blockedUserTag = routingIdentity

/**
 * [docs/28 D2/D8/D9] Explicit owner cleanup for tables that have NO FK to User
 * (UserHiddenConversation, Story, BlockedUser). Used on account deletion / the
 * dead-man switch — it used to rely on `onDelete: Cascade`, which no longer
 * exists (the column values are sealed, so an FK cannot be satisfied).
 */
export interface SealedOwnedRowsPrisma {
  userHiddenConversation: { deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }> };
  story: { deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }> };
  blockedUser: { deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }> };
  // [AUDIT reports] Reporter/reported are stored sealed (no FK).
  report: { deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }> };
  // [docs/44 §44.23 N4] Message-request rows are owned by the recipient.
  messageRequest: { deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }> };
}

export async function purgeSealedUserRows(
  prisma: SealedOwnedRowsPrisma,
  userId: string
): Promise<void> {
  // One candidate list is used for every sealed column (they share the seal key),
  // so a key-ring rotation leaves no orphaned rows.
  const candidates = await routingCandidates(userId)
  await prisma.userHiddenConversation.deleteMany({ where: { userId: { in: candidates } } })
  await prisma.story.deleteMany({ where: { authorTag: { in: candidates } } })
  await prisma.blockedUser.deleteMany({
    where: { OR: [{ blockerTag: { in: candidates } }, { blockedTag: { in: candidates } }] },
  })
  // Reports naming this user (as reporter OR reported) go too: after the account
  // is gone their details cannot be acted on, and keeping a sealed pair after
  // deletion breaks the "delete the trace" promise.
  await prisma.report.deleteMany({
    where: { OR: [{ reporterSealed: { in: candidates } }, { reportedSealed: { in: candidates } }] },
  })
  await prisma.messageRequest.deleteMany({ where: { userId: { in: candidates } } })
}

/** Revocation (kick/leave): delete a user's membership row in a conversation. */
export async function deleteMembership(
  prisma: MembershipPrisma,
  input: { userId: string; conversationId: string }
): Promise<number> {
  const candidates = await routingCandidates(input.userId)
  const result = await prisma.userHiddenConversation.deleteMany({
    where: { userId: { in: candidates }, conversationId: input.conversationId },
  })
  return result.count
}

/**
 * Delete the membership row, then run the notification. The order is deliberate:
 * a DB failure must not tell the client the user left while the row still grants
 * access.
 */
export async function removeMembershipAndNotify(
  prisma: MembershipPrisma,
  input: { userId: string; conversationId: string },
  notify: () => Promise<void>
): Promise<number> {
  const removed = await deleteMembership(prisma, input)
  await notify()
  return removed
}
