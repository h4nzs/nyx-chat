// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// Gate order is frozen: token → admin → member count; fail-closed, no branch falls through to allow.

import { credentialTokenMatches } from './atRestSecrets.js';
import { extractHeader, requireAdminCapability, type AdminCapabilityDb } from './adminCapability.js';
import { findMembership, type MembershipLookup } from './routingIdentity.js';

export type GroupGate =
  | { ok: true }
  | { ok: false; status: number; error: string };

export const BLIND_AUTH_REQUIRED = 'BLIND_AUTH_REQUIRED: Invalid or missing X-Group-Token';

export const MEMBERS_REMAIN = 'MEMBERS_REMAIN: group still has active members';

export interface GroupAccessDb {
  conversation: {
    findUnique(args: {
      where: { id: string };
      select: {
        groupState?: boolean | {
          select: {
            authSecret?: boolean;
            adminSecretHash?: boolean;
            groupTokenExpiresAt?: boolean;
          };
        };
      };
    }): Promise<{
      groupState?: {
        authSecret?: string | null;
        adminSecretHash?: string | null;
        groupTokenExpiresAt?: Date | null;
      } | null;
    } | null>;
  };
  userHiddenConversation: {
    findFirst(args: {
      where: Record<string, unknown>;
      select: { id?: boolean };
    }): Promise<{ id?: string } | null>;
    count(args: { where: { conversationId: string } }): Promise<number>;
  };
}

export interface GroupAccessRequest {
  headers: Record<string, unknown>;
}

function groupToken(headers: Record<string, unknown>): string {
  return extractHeader(headers['x-group-token']);
}

async function checkGroupToken(
  db: GroupAccessDb,
  conversationId: string,
  headers: Record<string, unknown>
): Promise<GroupGate> {
  const conversation = await db.conversation.findUnique({
    where: { id: conversationId },
    select: { groupState: { select: { authSecret: true, groupTokenExpiresAt: true } } },
  });
  if (!conversation) return { ok: false, status: 404, error: 'Not found' };
  // Token TTL applies to member and metadata writes; null means a group without TTL, not a bypass.
  const expiresAt = conversation.groupState?.groupTokenExpiresAt
    ? new Date(conversation.groupState.groupTokenExpiresAt).getTime()
    : null;
  if (
    !credentialTokenMatches(conversation.groupState?.authSecret ?? null, groupToken(headers)) ||
    (expiresAt !== null && expiresAt <= Date.now())
  ) {
    return { ok: false, status: 403, error: BLIND_AUTH_REQUIRED };
  }
  return { ok: true };
}

export function authorizeMemberMutation(
  db: GroupAccessDb,
  conversationId: string,
  headers: Record<string, unknown>
): Promise<GroupGate> {
  return checkGroupToken(db, conversationId, headers);
}

export function authorizeMemberRemoval(
  db: GroupAccessDb,
  conversationId: string,
  headers: Record<string, unknown>
): Promise<GroupGate> {
  return requireAdminCapability(db as unknown as AdminCapabilityDb, conversationId, headers);
}

export async function authorizeMemberLeave(
  db: GroupAccessDb,
  conversationId: string,
  headers: Record<string, unknown>,
  userId: string
): Promise<GroupGate> {
  const tokenGate = await checkGroupToken(db, conversationId, headers);
  if (tokenGate.ok) return tokenGate;
  if (tokenGate.status === 404) return tokenGate;

  const ownsDeliveryToken = await findMembership(
    db as unknown as MembershipLookup,
    { userId, conversationId }
  );
  if (!ownsDeliveryToken) return tokenGate;

  return { ok: true };
}

// A missing conversation answers 403 (not 404) on details; keep the client contract.
export async function authorizeDetailsWrite(
  db: GroupAccessDb,
  conversationId: string,
  headers: Record<string, unknown>
): Promise<GroupGate> {
  const tokenGate = await checkGroupToken(db, conversationId, headers);
  if (tokenGate.ok) return requireAdminCapability(db as unknown as AdminCapabilityDb, conversationId, headers);
  return { ok: false, status: 403, error: BLIND_AUTH_REQUIRED };
}

export function authorizeKeyRotation(
  db: GroupAccessDb,
  conversationId: string,
  headers: Record<string, unknown>
): Promise<GroupGate> {
  return requireAdminCapability(db as unknown as AdminCapabilityDb, conversationId, headers);
}

// Purge checks MEMBERS_REMAIN before deleting anything; ok means the caller may delete.
export async function authorizeGroupPurge(
  db: GroupAccessDb,
  conversationId: string,
  headers: Record<string, unknown>
): Promise<GroupGate> {
  const conversation = await db.conversation.findUnique({
    where: { id: conversationId },
    select: { groupState: { select: { authSecret: true } } },
  });
  if (!conversation) return { ok: false, status: 404, error: 'Not found' };
  if (!conversation.groupState) return { ok: false, status: 400, error: 'Not a group' };
  if (!credentialTokenMatches(conversation.groupState.authSecret ?? null, groupToken(headers))) {
    return { ok: false, status: 403, error: BLIND_AUTH_REQUIRED };
  }

  const adminGate = await requireAdminCapability(db as unknown as AdminCapabilityDb, conversationId, headers);
  if (!adminGate.ok) return adminGate;

  const remainingMembers = await db.userHiddenConversation.count({ where: { conversationId } });
  if (remainingMembers > 0) {
    return { ok: false, status: 409, error: MEMBERS_REMAIN };
  }
  return { ok: true };
}
