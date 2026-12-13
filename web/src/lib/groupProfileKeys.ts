// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import { parseGroupMembers } from '@nyx/shared';
import { useConversationStore } from '@store/conversation';

const firedProfileSync = new Set<string>();

async function require_auth_id(): Promise<string> {
  const { useAuthStore } = await import('@store/auth');
  const id = useAuthStore.getState().user?.id;
  if (!id) throw new Error('Not authenticated');
  return id;
}

export interface RosterKeySummary {
  mine: boolean;
  total: number;
  withKeys: number;
}

function getDecryptedRoster(conversationId: string): ReturnType<typeof parseGroupMembers> | undefined {
  const conv = useConversationStore.getState().conversations.find(c => c.id === conversationId);
  const meta = conv?.decryptedMetadata as { v?: number; members?: unknown } | undefined;
  if (!meta || (meta.v !== 3)) return undefined;
  return parseGroupMembers(meta.members);
}

export async function mergeMyProfileKeyIntoRoster(
  members: Array<{ userId: string; role: string; joinedAtGeneration: number; profileKey?: string }>,
): Promise<void> {
  try {
    const myId = await require_auth_id();
    const { getProfileKey } = await import('@lib/keychainDb');
    const myKey = await getProfileKey(myId);
    if (!myKey) return;
    const entry = members.find(m => m.userId === myId);
    if (entry) {
      entry.profileKey = myKey;
    } else {
      return;
    }
  } catch {
  }
}

export async function applyGroupProfileKeys(
  conversationId: string,
  membersRaw: unknown,
): Promise<RosterKeySummary> {
  const summary: RosterKeySummary = { mine: false, total: 0, withKeys: 0 };
  const roster = getDecryptedRoster(conversationId);
  const members = parseGroupMembers(membersRaw);
  const rosterList = roster ?? members;
  if (!rosterList || rosterList.length === 0) return summary;
  const myId = await require_auth_id().catch(() => '');
  const { getProfileKey, saveProfileKey } = await import('@lib/keychainDb');
  let myEntryMissingKey = false;
  for (const m of rosterList) {
    summary.total++;
    if (m.userId === myId) {
      summary.mine = Boolean(m.profileKey);
      if (!m.profileKey) myEntryMissingKey = true;
      continue;
    }
    if (!m.profileKey) continue;
    summary.withKeys++;
    const existing = await getProfileKey(m.userId);
    if (!existing) {
      await saveProfileKey(m.userId, m.profileKey!).catch(() => {});
    }
  }
  if (myEntryMissingKey) void maybeFireProfileSync(conversationId);
  return summary;
}

export async function shouldFireProfileSync(conversationId: string): Promise<boolean> {
  if (firedProfileSync.has(conversationId)) return false;
  const roster = getDecryptedRoster(conversationId);
  if (!roster) return true;
  const myId = await require_auth_id().catch(() => '');
  if (!myId) return false;
  const mine = roster.find(m => m.userId === myId);
  return mine ? !mine.profileKey : true;
}

export async function maybeFireProfileSync(conversationId: string): Promise<boolean> {
  if (firedProfileSync.has(conversationId)) return false;
  try {
    const myId = await require_auth_id();
    const { getProfileKey } = await import('@lib/keychainDb');
    const key = await getProfileKey(myId);
    if (!key) return false;
    firedProfileSync.add(conversationId);
    const { useMessageStore } = await import('@store/message');
    await useMessageStore.getState().sendMessage(conversationId, {
      content: JSON.stringify({ type: 'PROFILE_SYNC', profileKey: key }),
      isSilent: true,
    });
    return true;
  } catch {
    return false;
  }
}

export function resetProfileSyncState(): void {
  firedProfileSync.clear();
}
