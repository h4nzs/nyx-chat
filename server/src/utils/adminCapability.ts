// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
import { createHash } from 'node:crypto'
import { safeEqualStrings } from './validate.js'
export function extractHeader(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return (value[0] as string) ?? '';
  return '';
}

export function hashAdminToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function isAdminTokenValid(adminSecretHash: string | null | undefined, presentedToken: string): boolean {
  if (!adminSecretHash) return false;
  if (!presentedToken) return false;
  return safeEqualStrings(adminSecretHash, hashAdminToken(presentedToken));
}

export interface AdminCapabilityDb {
  conversation: {
    findUnique(args: {
      where: { id: string };
      select: { groupState?: { select: { adminSecretHash?: boolean } } };
    }): Promise<{ groupState?: { adminSecretHash?: string | null } | null } | null>;
  };
}

export async function requireAdminCapability(
  db: AdminCapabilityDb,
  conversationId: string,
  headers: Record<string, unknown>
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const conversation = await db.conversation.findUnique({
    where: { id: conversationId },
    select: { groupState: { select: { adminSecretHash: true } } },
  });
  if (!conversation) return { ok: false, status: 404, error: 'Not found' };
  if (!isAdminTokenValid(conversation.groupState?.adminSecretHash, extractHeader(headers['x-admin-token']))) {
    return { ok: false, status: 403, error: 'ADMIN_AUTH_REQUIRED: Invalid or missing X-Admin-Token' };
  }
  return { ok: true };
}
