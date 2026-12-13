// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import type { Pseudonym, DeliveryToken, GroupMemberEntry, GroupRole } from '@nyx/shared';
import { asPseudonym, asDeliveryToken, parseGroupMembers, roleAtLeast } from '@nyx/shared';
import { useAuthStore } from '@store/auth';
import { useConversationStore } from '@store/conversation';
import { useSettingsStore } from '@store/settings';
import { isBurnerConversation } from '@lib/coverTraffic';

const PSEUDONYM_BYTES = 16;
const MEMBER_TOKEN_BYTES = 32;

export async function generateDeliveryToken(): Promise<DeliveryToken> {
  const { getSodium } = await import('./sodiumInitializer');
  const sodium = await getSodium();
  const raw = sodium.randombytes_buf(MEMBER_TOKEN_BYTES);
  try {
    return asDeliveryToken(sodium.to_base64(raw, sodium.base64_variants.URLSAFE_NO_PADDING));
  } finally {
    sodium.memzero(raw);
  }
}

export async function deriveConversationToken(conversationId: string): Promise<DeliveryToken> {
  const { getSodium } = await import('./sodiumInitializer');
  const sodium = await getSodium();
  const masterSeed = await useAuthStore.getState().getMasterSeedIfUnlocked();
  if (!masterSeed) throw new Error('CONVERSATION_TOKEN_UNAVAILABLE');
  const digest = sodium.crypto_generichash(
    MEMBER_TOKEN_BYTES,
    new TextEncoder().encode(`nyx-1to1-token-v1:${conversationId}`),
    masterSeed,
  );
  return asDeliveryToken(sodium.to_base64(digest, sodium.base64_variants.URLSAFE_NO_PADDING));
}

export async function generateDeliveryTokenMap(participantIds: string[]): Promise<Record<string, string>> {
  const map: Record<string, string> = {};
  const seen = new Set<string>();
  for (const uid of participantIds) {
    let token = await generateDeliveryToken();
    while (seen.has(token)) token = await generateDeliveryToken();
    seen.add(token);
    map[uid] = token;
  }
  return map;
}

export function getDeliveryTokenMap(conversationId: string): Record<string, string> | undefined {
  const conv = useConversationStore.getState().conversations.find(c => c.id === conversationId);
  const meta = conv?.decryptedMetadata as { v?: number; deliveryTokenMap?: Record<string, string> } | undefined;
  return (meta?.v === 2 || meta?.v === 3) ? meta.deliveryTokenMap : undefined;
}

export function getMyDeliveryToken(conversationId: string): DeliveryToken | undefined {
  const map = getDeliveryTokenMap(conversationId);
  if (!map) return undefined;
  const myId = useAuthStore.getState().user?.id;
  if (!myId) return undefined;
  const token = map[myId];
  return token ? asDeliveryToken(token) : undefined;
}

export function collectMyDeliveryTokens(): DeliveryToken[] {
  const myId = useAuthStore.getState().user?.id;
  if (!myId) return [];
  const tokens: DeliveryToken[] = [];
  for (const conv of useConversationStore.getState().conversations) {
    const meta = conv.decryptedMetadata as { v?: number; deliveryTokenMap?: Record<string, string> } | undefined;
    if ((meta?.v !== 2 && meta?.v !== 3) || !meta.deliveryTokenMap) continue;
    const token = meta.deliveryTokenMap[myId];
    if (token) tokens.push(asDeliveryToken(token));
  }
  return tokens;
}

export function getMyGroupToken(conversationId: string): string | undefined {
  const conv = useConversationStore.getState().conversations.find(c => c.id === conversationId);
  const meta = conv?.decryptedMetadata as { v?: number; authSecret?: string } | undefined;
  return (meta?.v === 2 || meta?.v === 3) ? meta.authSecret : undefined;
}

export async function generateGroupPseudonym(): Promise<Pseudonym> {
  const { getSodium } = await import('./sodiumInitializer');
  const sodium = await getSodium();
  const raw = sodium.randombytes_buf(PSEUDONYM_BYTES);
  try {
    return asPseudonym(sodium.to_base64(raw, sodium.base64_variants.URLSAFE_NO_PADDING));
  } finally {
    sodium.memzero(raw);
  }
}

export async function generatePseudonymMap(participantIds: string[]): Promise<Record<string, string>> {
  const map: Record<string, string> = {};
  const seen = new Set<string>();
  for (const uid of participantIds) {
    let pseudo = await generateGroupPseudonym();
    while (seen.has(pseudo)) pseudo = await generateGroupPseudonym();
    seen.add(pseudo);
    map[pseudo] = uid;
  }
  return map;
}

export function getPseudonymMap(conversationId: string): Record<string, string> | undefined {
  const conv = useConversationStore.getState().conversations.find(c => c.id === conversationId);
  const meta = conv?.decryptedMetadata as { v?: number; pseudonymMap?: Record<string, string> } | undefined;
  return (meta?.v === 2 || meta?.v === 3) ? meta.pseudonymMap : undefined;
}

export async function generateAdminCapabilityToken(): Promise<string> {
  const { getSodium } = await import('./sodiumInitializer');
  const sodium = await getSodium();
  return sodium.to_base64(sodium.randombytes_buf(32), sodium.base64_variants.URLSAFE_NO_PADDING);
}

export async function hashAdminCapabilityToken(token: string): Promise<string> {
  const subtle = crypto.subtle;
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
}

export function getMyAdminToken(conversationId: string): string | undefined {
  return useConversationStore.getState().conversations
    .find(c => c.id === conversationId)?.adminToken;
}

export function storeMyAdminToken(conversationId: string, token: string): void {
  useConversationStore.getState().updateConversation(conversationId, { adminToken: token } as never);
  void (async () => {
    try {
      const { encryptValueAtRest } = await import('./keychainDb');
      const { getKvStore } = await import('./storage/appKv');
      const KV_KEY = 'nyx_group_admin_tokens';
      const existing = (await (await getKvStore()).get<Record<string, string>>(KV_KEY)) ?? {};
      existing[conversationId] = await encryptValueAtRest(token);
      await (await getKvStore()).put({ key: KV_KEY, value: existing });
    } catch (e) {
      console.warn('[RBAC] Failed to persist admin token:', e);
    }
  })();
}

export async function hydrateMyAdminTokens(): Promise<void> {
  try {
    const { decryptValueAtRest } = await import('./keychainDb');
    const { getKvStore } = await import('./storage/appKv');
    const existing = (await (await getKvStore()).get<Record<string, string>>('nyx_group_admin_tokens')) ?? {};
    const convStore = useConversationStore.getState();
    for (const [convId, enc] of Object.entries(existing)) {
      if (!convStore.conversations.some(c => c.id === convId)) continue;
      if (convStore.conversations.find(c => c.id === convId)?.adminToken) continue;
      const plain = enc ? await decryptValueAtRest(enc) : null;
      if (plain) convStore.updateConversation(convId, { adminToken: plain } as never);
    }
  } catch (e) {
    console.warn('[RBAC] Failed to hydrate admin tokens:', e);
  }
}

export function getGroupMembers(conversationId: string): GroupMemberEntry[] | undefined {
  const conv = useConversationStore.getState().conversations.find(c => c.id === conversationId);
  const meta = conv?.decryptedMetadata as { v?: number; members?: unknown } | undefined;
  return meta?.v === 3 ? parseGroupMembers(meta.members) : undefined;
}

export function getMyGroupRole(conversationId: string): GroupRole | undefined {
  const myId = useAuthStore.getState().user?.id;
  if (!myId) return undefined;
  return getGroupMembers(conversationId)?.find(m => m.userId === myId)?.role;
}

export function amIGroupAdmin(conversationId: string): boolean {
  const role = getMyGroupRole(conversationId);
  return !!role && roleAtLeast(role, 'ADMIN');
}

export async function getMyPseudonym(conversationId: string): Promise<Pseudonym | undefined> {
  const map = getPseudonymMap(conversationId);
  if (!map) return undefined;
  const myId = useAuthStore.getState().user?.id;
  if (!myId) return undefined;
  const found = Object.entries(map).find(([, uid]) => uid === myId);
  return found ? asPseudonym(found[0]) : undefined;
}

export async function ensureMyPseudonym(conversationId: string): Promise<Pseudonym | undefined> {
  const direct = await getMyPseudonym(conversationId);
  if (direct) return direct;

  const conv = useConversationStore.getState().conversations.find(c => c.id === conversationId);
  if (!conv?.encryptedMetadata) return undefined;

  try {
    const wrapper = JSON.parse(String(conv.encryptedMetadata)) as { v?: number; kind?: string };
    if (wrapper?.v !== 2 || wrapper?.kind !== 'group_metadata') return undefined;
  } catch {
    return undefined;
  }

  try {
    const { decryptGroupMetadata } = await import('@utils/crypto');
    const dec = await decryptGroupMetadata(String(conv.encryptedMetadata), conversationId);
    const map = (dec as { pseudonymMap?: Record<string, string> } | null)?.pseudonymMap;
    const found = findPseudonymInMap(map, useAuthStore.getState().user?.id);
    return found ? asPseudonym(found) : undefined;
  } catch {
    return undefined;
  }
}

export async function resolveSenderIdentityForGroup(conversationId: string): Promise<string | undefined> {
  return ensureMyPseudonym(conversationId);
}

export function requireGroupSenderIdentity(
  senderPseudonym: string | undefined,
  conversationId: string
): string {
  if (!senderPseudonym) {
    throw new Error(
      `Pseudonym pengirim grup tidak tersedia untuk ${conversationId}: metadata grup v2/v3 belum ` +
        'ter-dekripsi atau tidak membawa pseudonymMap. Sinkronkan metadata grup (muat ulang / tunggu ' +
        'catch-up) lalu kirim ulang.'
    );
  }
  return senderPseudonym;
}

export function resolvePseudonymToUserId(conversationId: string, pseudonym: string): string | undefined {
  return getPseudonymMap(conversationId)?.[pseudonym];
}

export function findPseudonymInMap(map: Record<string, string> | undefined, userId: string | undefined): string | undefined {
  if (!map || !userId) return undefined;
  const found = Object.entries(map).find(([, uid]) => uid === userId);
  return found?.[0];
}

export function isEphemeralReceipts(conversationId: string): boolean {
  if (isBurnerConversation(conversationId)) return true;
  return useSettingsStore.getState().ephemeralReceiptsGroups.includes(conversationId);
}

export function scheduleEphemeralReceipt(
  conversationId: string,
  maxDelayMs: number,
  send: () => void,
): void {
  const delay = Math.floor(Math.random() * Math.max(0, maxDelayMs));
  if (delay === 0) {
    send();
    return;
  }
  setTimeout(send, delay);
}

export const RECEIPT_JITTER_MAX_MS = 45_000;
