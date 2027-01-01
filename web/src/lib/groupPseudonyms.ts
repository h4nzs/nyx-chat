// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { Pseudonym, DeliveryToken, GroupMemberEntry, GroupRole } from '@nyx/shared'
import {
  asPseudonym,
  asDeliveryToken,
  getParticipantUserId,
  parseGroupMembers,
  roleAtLeast
} from '@nyx/shared'
import { useAuthStore } from '@store/auth'
import { useConversationStore } from '@store/conversation'
import { useSettingsStore } from '@store/settings'
import { isBurnerConversation } from '@lib/coverTraffic'
import { readSealedStringMap, writeSealedStringMap } from './storage/sealedKv'
import { createLogger } from './logger'

const logger = createLogger('lib/groupPseudonyms')

const PSEUDONYM_BYTES = 16
const MEMBER_TOKEN_BYTES = 32
const INVITE_TOKENS_KEY = 'nyx_group_invite_delivery_tokens'
const MAILBOX_OVERRIDES_KEY = 'nyx_group_mailbox_overrides_v1'
const bootstrapTokens = new Map<string, string>()
const mailboxTokenOverrides = new Map<string, string>()

function mailboxOverrideKey(conversationId: string, userId: string): string {
  return `${conversationId}|${userId}`
}

export function getBootstrapDeliveryToken(conversationId: string): string | undefined {
  return bootstrapTokens.get(conversationId)
}

export async function hydrateBootstrapDeliveryTokens(): Promise<void> {
  const stored = await readSealedStringMap(INVITE_TOKENS_KEY)
  for (const [conversationId, token] of Object.entries(stored)) {
    if (!bootstrapTokens.has(conversationId)) bootstrapTokens.set(conversationId, token)
  }
}

export async function rememberBootstrapDeliveryToken(
  conversationId: string,
  token: string
): Promise<void> {
  bootstrapTokens.set(conversationId, token)
  const stored = await readSealedStringMap(INVITE_TOKENS_KEY)
  stored[conversationId] = token
  await writeSealedStringMap(INVITE_TOKENS_KEY, stored)
}

export async function generateDeliveryToken(): Promise<DeliveryToken> {
  const { getSodium } = await import('./sodiumInitializer')
  const sodium = await getSodium()
  const raw = sodium.randombytes_buf(MEMBER_TOKEN_BYTES)
  try {
    return asDeliveryToken(sodium.to_base64(raw, sodium.base64_variants.URLSAFE_NO_PADDING))
  } finally {
    sodium.memzero(raw)
  }
}

export async function deriveConversationToken(conversationId: string): Promise<DeliveryToken> {
  const { getSodium } = await import('./sodiumInitializer')
  const sodium = await getSodium()
  const masterSeed = await useAuthStore.getState().getMasterSeedIfUnlocked()
  if (!masterSeed) throw new Error('CONVERSATION_TOKEN_UNAVAILABLE')
  const digest = sodium.crypto_generichash(
    MEMBER_TOKEN_BYTES,
    new TextEncoder().encode(`nyx-1to1-token-v1:${conversationId}`),
    masterSeed
  )
  return asDeliveryToken(sodium.to_base64(digest, sodium.base64_variants.URLSAFE_NO_PADDING))
}

export async function generateDeliveryTokenMap(
  participantIds: string[]
): Promise<Record<string, string>> {
  const map: Record<string, string> = {}
  const seen = new Set<string>()
  for (const uid of participantIds) {
    let token = await generateDeliveryToken()
    while (seen.has(token)) token = await generateDeliveryToken()
    seen.add(token)
    map[uid] = token
  }
  return map
}

export function getDeliveryTokenMap(conversationId: string): Record<string, string> | undefined {
  const conv = useConversationStore.getState().conversations.find((c) => c.id === conversationId)
  const meta = conv?.decryptedMetadata as
    | { v?: number; deliveryTokenMap?: Record<string, string> }
    | undefined
  return meta?.v === 2 || meta?.v === 3 ? meta.deliveryTokenMap : undefined
}

export async function hydrateGroupMailboxOverrides(): Promise<void> {
  const stored = await readSealedStringMap(MAILBOX_OVERRIDES_KEY)
  for (const [key, token] of Object.entries(stored)) {
    if (!mailboxTokenOverrides.has(key)) mailboxTokenOverrides.set(key, token)
  }
}

export function getGroupMailboxTokenOverride(
  conversationId: string,
  userId: string
): string | undefined {
  return mailboxTokenOverrides.get(mailboxOverrideKey(conversationId, userId))
}

export async function setGroupMailboxTokenOverride(
  conversationId: string,
  userId: string,
  token: string | null
): Promise<void> {
  const key = mailboxOverrideKey(conversationId, userId)
  if (token) mailboxTokenOverrides.set(key, token)
  else mailboxTokenOverrides.delete(key)
  const stored: Record<string, string> = {}
  for (const [overrideKey, overrideToken] of mailboxTokenOverrides.entries()) {
    stored[overrideKey] = overrideToken
  }
  await writeSealedStringMap(MAILBOX_OVERRIDES_KEY, stored)
}

export function resetGroupMailboxOverridesForTests(): void {
  mailboxTokenOverrides.clear()
}

export function resetGroupPseudonymsForTests(): void {
  bootstrapTokens.clear()
  mailboxTokenOverrides.clear()
}

// Block rotation stores a separate mailbox handle so the creator-issued
// membership token stays valid for auth and epoch checks.
export function getGroupMailboxTokenForUser(
  conversationId: string,
  userId: string
): string | undefined {
  const override = getGroupMailboxTokenOverride(conversationId, userId)
  if (override) return override
  const conv = useConversationStore.getState().conversations.find((c) => c.id === conversationId)
  if (!conv?.isGroup) return undefined
  const meta = conv.decryptedMetadata as
    | { v?: number; deliveryTokenMap?: Record<string, string> }
    | undefined
  if (meta?.v !== 2 && meta?.v !== 3) return undefined
  return meta.deliveryTokenMap?.[userId]
}

export function getMyGroupMailboxToken(conversationId: string): DeliveryToken | undefined {
  const conv = useConversationStore.getState().conversations.find((c) => c.id === conversationId)
  if (!conv?.isGroup) return undefined
  const myId = useAuthStore.getState().user?.id
  if (!myId) return undefined
  const token = getGroupMailboxTokenForUser(conversationId, myId)
  return token ? asDeliveryToken(token) : undefined
}

export function getMyDeliveryToken(conversationId: string): DeliveryToken | undefined {
  const map = getDeliveryTokenMap(conversationId)
  const myId = useAuthStore.getState().user?.id
  if (!myId) return undefined
  // An offline invitee has only the bootstrap token until metadata decrypts.
  const token = map?.[myId] ?? bootstrapTokens.get(conversationId)
  return token ? asDeliveryToken(token) : undefined
}

export function collectMyDeliveryTokens(): DeliveryToken[] {
  const myId = useAuthStore.getState().user?.id
  if (!myId) return []
  const tokens: DeliveryToken[] = []
  const seen = new Set<string>()
  for (const conv of useConversationStore.getState().conversations) {
    const meta = conv.decryptedMetadata as
      | { v?: number; deliveryTokenMap?: Record<string, string> }
      | undefined
    const token =
      (meta?.v === 2 || meta?.v === 3 ? meta.deliveryTokenMap?.[myId] : undefined) ??
      bootstrapTokens.get(conv.id)
    if (token && !seen.has(token)) {
      seen.add(token)
      tokens.push(asDeliveryToken(token))
    }
  }
  return tokens
}

export function getMyGroupToken(conversationId: string): string | undefined {
  const conv = useConversationStore.getState().conversations.find((c) => c.id === conversationId)
  const meta = conv?.decryptedMetadata as { v?: number; authSecret?: string } | undefined
  return meta?.v === 2 || meta?.v === 3 ? meta.authSecret : undefined
}

// The server invalidates the old epoch token as soon as it issues the new one,
// so mailbox proof issuance during rotation must see the new token immediately.
export function setLocalGroupToken(conversationId: string, token: string): void {
  const conversations = useConversationStore.getState().conversations
  useConversationStore.setState({
    conversations: conversations.map((conversation) => {
      if (conversation.id !== conversationId || !conversation.isGroup) return conversation
      const meta = conversation.decryptedMetadata as { v?: number; authSecret?: string } | undefined
      if (!meta || (meta.v !== 2 && meta.v !== 3)) return conversation
      return {
        ...conversation,
        decryptedMetadata: { ...meta, authSecret: token }
      } as typeof conversation
    })
  })
}

export async function generateGroupPseudonym(): Promise<Pseudonym> {
  const { getSodium } = await import('./sodiumInitializer')
  const sodium = await getSodium()
  const raw = sodium.randombytes_buf(PSEUDONYM_BYTES)
  try {
    return asPseudonym(sodium.to_base64(raw, sodium.base64_variants.URLSAFE_NO_PADDING))
  } finally {
    sodium.memzero(raw)
  }
}

export async function generatePseudonymMap(
  participantIds: string[]
): Promise<Record<string, string>> {
  const map: Record<string, string> = {}
  const seen = new Set<string>()
  for (const uid of participantIds) {
    let pseudo = await generateGroupPseudonym()
    while (seen.has(pseudo)) pseudo = await generateGroupPseudonym()
    seen.add(pseudo)
    map[pseudo] = uid
  }
  return map
}

export function getPseudonymMap(conversationId: string): Record<string, string> | undefined {
  const conv = useConversationStore.getState().conversations.find((c) => c.id === conversationId)
  const meta = conv?.decryptedMetadata as
    | { v?: number; pseudonymMap?: Record<string, string> }
    | undefined
  return meta?.v === 2 || meta?.v === 3 ? meta.pseudonymMap : undefined
}

export async function generateAdminCapabilityToken(): Promise<string> {
  const { getSodium } = await import('./sodiumInitializer')
  const sodium = await getSodium()
  return sodium.to_base64(sodium.randombytes_buf(32), sodium.base64_variants.URLSAFE_NO_PADDING)
}

export async function hashAdminCapabilityToken(token: string): Promise<string> {
  const subtle = crypto.subtle
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(token))
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

export function getMyAdminToken(conversationId: string): string | undefined {
  return useConversationStore.getState().conversations.find((c) => c.id === conversationId)
    ?.adminToken
}

export function storeMyAdminToken(conversationId: string, token: string): void {
  useConversationStore.getState().updateConversation(conversationId, { adminToken: token } as never)
  void (async () => {
    try {
      const { encryptValueAtRest } = await import('./keychainDb')
      const { getKvStore } = await import('./storage/appKv')
      const KV_KEY = 'nyx_group_admin_tokens'
      const existing = (await (await getKvStore()).get<Record<string, string>>(KV_KEY)) ?? {}
      existing[conversationId] = await encryptValueAtRest(token)
      await (await getKvStore()).put({ key: KV_KEY, value: existing })
    } catch (e) {
      logger.warn('[RBAC] Failed to persist admin token:', e)
    }
  })()
}

export async function hydrateMyAdminTokens(): Promise<void> {
  try {
    const { decryptValueAtRest } = await import('./keychainDb')
    const { getKvStore } = await import('./storage/appKv')
    const existing =
      (await (await getKvStore()).get<Record<string, string>>('nyx_group_admin_tokens')) ?? {}
    const convStore = useConversationStore.getState()
    for (const [convId, enc] of Object.entries(existing)) {
      if (!convStore.conversations.some((c) => c.id === convId)) continue
      if (convStore.conversations.find((c) => c.id === convId)?.adminToken) continue
      const plain = enc ? await decryptValueAtRest(enc) : null
      if (plain) convStore.updateConversation(convId, { adminToken: plain } as never)
    }
  } catch (e) {
    logger.warn('[RBAC] Failed to hydrate admin tokens:', e)
  }
}

export function getGroupMembers(conversationId: string): GroupMemberEntry[] | undefined {
  const conv = useConversationStore.getState().conversations.find((c) => c.id === conversationId)
  const meta = conv?.decryptedMetadata as { v?: number; members?: unknown } | undefined
  return meta?.v === 3 ? parseGroupMembers(meta.members) : undefined
}

export function getMyGroupRole(conversationId: string): GroupRole | undefined {
  const myId = useAuthStore.getState().user?.id
  if (!myId) return undefined
  return getGroupMembers(conversationId)?.find((m) => m.userId === myId)?.role
}

export function amIGroupAdmin(conversationId: string): boolean {
  const role = getMyGroupRole(conversationId)
  return !!role && roleAtLeast(role, 'ADMIN')
}

export function isGroupAdminUserId(conversationId: string, userId: string): boolean {
  const conv = useConversationStore.getState().conversations.find((c) => c.id === conversationId)
  if (!conv) return false
  if (!conv.isGroup) return true
  const member = getGroupMembers(conversationId)?.find((m) => m.userId === userId)
  let role: GroupRole | undefined = member?.role
  if (!role) {
    const participant = conv.participants?.find(
      (p) => String(getParticipantUserId(p)) === userId || String(p.id) === userId
    )
    const raw = participant?.role ? String(participant.role).toUpperCase() : ''
    if (raw === 'ADMIN' || raw === 'OWNER' || raw === 'MEMBER') role = raw as GroupRole
  }
  return !!role && roleAtLeast(role, 'ADMIN')
}

// Group timer changes are admin-only, like Signal; a member's TIMER is ignored.
export function canSenderChangeTimer(conversationId: string, senderId: string): boolean {
  const conv = useConversationStore.getState().conversations.find((c) => c.id === conversationId)
  if (!conv) return false
  if (!conv.isGroup) return true
  const realId = resolvePseudonymToUserId(conversationId, senderId) ?? senderId
  return isGroupAdminUserId(conversationId, realId)
}

// Pinned messages are admin-only in groups, like Signal; both sides can pin in a DM.
export function canSenderPinMessages(conversationId: string, senderId: string): boolean {
  const conv = useConversationStore.getState().conversations.find((c) => c.id === conversationId)
  if (!conv) return false
  if (!conv.isGroup) return true
  const realId = resolvePseudonymToUserId(conversationId, senderId) ?? senderId
  return isGroupAdminUserId(conversationId, realId)
}

export async function getMyPseudonym(conversationId: string): Promise<Pseudonym | undefined> {
  const map = getPseudonymMap(conversationId)
  if (!map) return undefined
  const myId = useAuthStore.getState().user?.id
  if (!myId) return undefined
  const found = Object.entries(map).find(([, uid]) => uid === myId)
  return found ? asPseudonym(found[0]) : undefined
}

export async function ensureMyPseudonym(conversationId: string): Promise<Pseudonym | undefined> {
  const direct = await getMyPseudonym(conversationId)
  if (direct) return direct

  const conv = useConversationStore.getState().conversations.find((c) => c.id === conversationId)
  if (!conv?.encryptedMetadata) return undefined

  try {
    const wrapper = JSON.parse(String(conv.encryptedMetadata)) as { v?: number; kind?: string }
    if (wrapper?.v !== 2 || wrapper?.kind !== 'group_metadata') return undefined
  } catch {
    return undefined
  }

  try {
    const { decryptGroupMetadata } = await import('@utils/crypto')
    const dec = await decryptGroupMetadata(String(conv.encryptedMetadata), conversationId)
    const map = (dec as { pseudonymMap?: Record<string, string> } | null)?.pseudonymMap
    const found = findPseudonymInMap(map, useAuthStore.getState().user?.id)
    return found ? asPseudonym(found) : undefined
  } catch {
    return undefined
  }
}

export async function resolveSenderIdentityForGroup(
  conversationId: string
): Promise<string | undefined> {
  return ensureMyPseudonym(conversationId)
}

export function requireGroupSenderIdentity(
  senderPseudonym: string | undefined,
  conversationId: string
): string {
  if (!senderPseudonym) {
    throw new Error(
      `Group sender pseudonym is not available for ${conversationId}: group metadata v2/v3 is not ` +
        'decrypted yet or has no pseudonymMap. Sync the group metadata (reload / wait for ' +
        'catch-up) then send again.'
    )
  }
  return senderPseudonym
}

export function resolvePseudonymToUserId(
  conversationId: string,
  pseudonym: string
): string | undefined {
  return getPseudonymMap(conversationId)?.[pseudonym]
}

export function findPseudonymInMap(
  map: Record<string, string> | undefined,
  userId: string | undefined
): string | undefined {
  if (!map || !userId) return undefined
  const found = Object.entries(map).find(([, uid]) => uid === userId)
  return found?.[0]
}

export function isEphemeralReceipts(conversationId: string): boolean {
  if (isBurnerConversation(conversationId)) return true
  return useSettingsStore.getState().ephemeralReceiptsGroups.includes(conversationId)
}

export function scheduleEphemeralReceipt(
  conversationId: string,
  maxDelayMs: number,
  send: () => void
): void {
  const delay = Math.floor(Math.random() * Math.max(0, maxDelayMs))
  if (delay === 0) {
    send()
    return
  }
  setTimeout(send, delay)
}

export const RECEIPT_JITTER_MAX_MS = 45_000
