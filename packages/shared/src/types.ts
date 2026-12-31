// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { z } from 'zod'
import { MinimalUserSchema, IncomingMessageSchema, MinimalConversationSchema } from './schemas.js'
import type { UserId, ConversationId, MessageId, StoryId } from './brands.js'

export type { UserId, ConversationId, MessageId, StoryId }

export type MinimalProfile = {
  id: UserId
  name?: string
  username?: string
  usernameHash?: string
  avatarUrl?: string | null
  [key: string]: unknown
}

export type User = z.infer<typeof MinimalUserSchema> & {
  hasCompletedOnboarding?: boolean
  usernameHash?: string
  /** Public share-link id, separate from the blind index. */
  shareId?: string | null
  autoDestructDays?: number | null
}

export type ProfileUser = {
  id: UserId
  name?: string
  username?: string
  avatarUrl?: string | null
  encryptedProfile?: string | null
  /** Monotonic; a lower value is stale and must not overwrite. */
  profileVersion?: number
  pqPublicKey?: string
  signingKeyV2?: string | null
  isVerified?: boolean
}

/**
 * Aggregate receipt state, client-side only. A batch carries no reader
 * identity, and a per-member map is unsafe: every member opens the shared
 * group key, so it would show each member who else read what.
 */
export type MessageReceipt = 'DELIVERED' | 'READ'

export interface SystemMessagePayload {
  type: string
  conversationId?: string
  senderId?: string
  senderDeviceKey?: string
  deviceId?: string
  hostPqPk?: string
  savedCt?: string
  distributions?: {
    userId: string
    targetUserId?: string
    targetDeviceId?: string
    targetDeviceKey?: string
    encryptedKey?: string
    key?: string
    senderDeviceKey?: string
  }[]
  targetUserId?: string
  targetDeviceKey?: string
  key?: string
  encryptedKey?: string
  storyId?: string
  [key: string]: unknown
}

export type GroupKeyDistributionPayload = SystemMessagePayload & { type: 'GROUP_KEY_DISTRIBUTION' }
export type SystemKeyRequestPayload = SystemMessagePayload & { type: 'SYSTEM_KEY_REQUEST' }

export interface PollVote {
  userId: string
  optionIndexes: number[]
  voteCount: number
}

export interface PollState {
  question: string
  options: string[]
  allowMultiple: boolean
  authorId: string
  votes: PollVote[]
  terminated: boolean
}

export type Message = z.infer<typeof IncomingMessageSchema> & {
  tempId?: number
  type?: 'USER' | 'SYSTEM'
  sender?: {
    id: UserId
    encryptedProfile?: string | null
    name?: string
    username?: string
    avatarUrl?: string | null
  }
  imageUrl?: string | null
  fileUrl?: string | null
  fileKey?: string | null
  fileKeyToken?: string | null
  fileName?: string | null
  fileType?: string
  fileSize?: number
  sessionId?: string | null
  /** Per-conversation order; 0/undefined = legacy. */
  seq?: number
  /** Exact send time (ms), inside the ciphertext. Falls back to `createdAt`. */
  sentAt?: number
  createdAt: string
  error?: boolean
  preview?: string
  reactions?: { id: string; emoji: string; userId: UserId; isMessage?: boolean }[]
  poll?: PollState
  optimistic?: boolean
  repliedTo?: Message
  repliedToId?: MessageId
  linkPreview?: unknown
  duration?: number
  /**
   * From decrypted batches only. On my message: at least one recipient did it.
   * On a received message, `READ` means I acknowledged (stops a repeat batch).
   */
  receipt?: MessageReceipt
  status?: 'SENDING' | 'SENT' | 'FAILED'
  deletedAt?: string | Date | null
  expiresAt?: string | null
  /**
   * True when the sender chose auto-delete. Travels inside the ciphertext, so
   * the countdown shows only for real auto-delete.
   */
  autoDelete?: boolean
  /** Timer duration in seconds, sent inside the ciphertext. The receiver starts
   * its countdown on read, never from the sender's clock. */
  expireTimer?: number
  /** Centered chat notice shown when a conversation timer is set or turned off. */
  isTimerNotice?: boolean
  isBlindAttachment?: boolean
  isViewOnce?: boolean
  isViewed?: boolean
  viewOnceState?: 'opened' | 'expired' | 'invalid'
  isEdited?: boolean
  /** Whisper message: visible in chat, but the recipient gets no notification. */
  isSilent?: boolean
  /** Centered group moderation notice, persisted locally. */
  isGroupNotice?: boolean
  isDeletedLocal?: boolean
  deleteSecret?: string // blind authorization for deletion
}
export type Participant = {
  id: UserId
  userId?: UserId
  user?: {
    id: UserId
    pqPublicKey?: string
    signingKeyV2?: string | null
    devices?: { id: string; pqPublicKey?: string | null; signingKeyV2?: string | null }[]
    [key: string]: unknown
  }
  encryptedProfile?: string | null
  profileVersion?: number
  pqPublicKey?: string
  signingKeyV2?: string | null
  devices?: { id: string; pqPublicKey?: string | null; signingKeyV2?: string | null }[]
  name?: string
  username?: string
  avatarUrl?: string | null
  role: 'ADMIN' | 'MEMBER' | 'admin' | 'member'
  isPinned?: boolean
  joinedAt?: number
}

export type Conversation = z.infer<typeof MinimalConversationSchema> & {
  participants: Participant[]
  lastMessage: (Message & { preview?: string }) | null
  lastUpdated?: number
  authSecret?: string // blind authorization for group management
  /** Per-conversation disappearing timer in seconds; null/undefined = off. */
  expireTimer?: number | null
}

export interface GroupMetadataBase {
  title?: string
  description?: string
  avatarUrl?: string
  participants?: string[]
  /** Monotonic per full key/membership rotation. */
  generation: number
  /** 22-char base64url of 16 random bytes -> userId. */
  pseudonymMap: Record<string, string>
  /** Per-member delivery token -> userId. Lives only inside encrypted
   *  metadata; the server stores a member's own token, not the roster. */
  deliveryTokenMap?: Record<string, string>
}

// Per-group sender pseudonyms. The mapping lives only inside encrypted metadata;
// the server sees opaque `senderId` values that cannot be linked to accounts or
// across groups, and a generation bump makes messages unlinkable across rotations.
export interface GroupMetadataV2 extends GroupMetadataBase {
  /** Missing field = v1 (no pseudonyms). */
  v: 2
}

// The roster lives inside encrypted metadata (one source of truth), like
// Signal's membersV2. The server sees only an opaque blob plus blind auth.
export type GroupRole = 'OWNER' | 'ADMIN' | 'MEMBER'

export type GroupPermission = 'everyone' | 'admins'

export interface GroupPermissions {
  sendMessages: GroupPermission
  editGroupInfo: GroupPermission
  addMembers: GroupPermission
}

// Signal defaults: every member can send, edit group info, and add members.
export const DEFAULT_GROUP_PERMISSIONS: GroupPermissions = {
  sendMessages: 'everyone',
  editGroupInfo: 'everyone',
  addMembers: 'everyone'
}

function parseGroupPermission(value: unknown, fallback: GroupPermission): GroupPermission {
  if (value === undefined) return fallback
  return value === 'everyone' ? 'everyone' : 'admins'
}

export function parseGroupPermissions(input: unknown): GroupPermissions {
  if (!input || typeof input !== 'object') return { ...DEFAULT_GROUP_PERMISSIONS }
  const raw = input as Record<string, unknown>
  return {
    sendMessages: parseGroupPermission(raw.sendMessages, DEFAULT_GROUP_PERMISSIONS.sendMessages),
    editGroupInfo: parseGroupPermission(raw.editGroupInfo, DEFAULT_GROUP_PERMISSIONS.editGroupInfo),
    addMembers: parseGroupPermission(raw.addMembers, DEFAULT_GROUP_PERMISSIONS.addMembers)
  }
}

export interface GroupMemberEntry {
  /** 22-char userId. */
  userId: string
  role: GroupRole
  /** Metadata generation when the member joined. */
  joinedAtGeneration: number
  /**
   * Base64 profile key, injected by the metadata writer from its own keychain.
   * It is the only key channel for a passive member who never sent a message.
   */
  profileKey?: string
}

export interface GroupMetadataV3 extends GroupMetadataBase {
  /** v3 carries the roster with roles. */
  v: 3
  /** Full roster; the creator is OWNER. */
  members: GroupMemberEntry[]
  /** Admin-controlled access; missing means DEFAULT_GROUP_PERMISSIONS. */
  permissions?: GroupPermissions
}

/** Validate a role from untrusted input (decrypted metadata or payload). */
export function isGroupRole(value: unknown): value is GroupRole {
  return value === 'OWNER' || value === 'ADMIN' || value === 'MEMBER'
}

/** Rank: OWNER > ADMIN > MEMBER. */
export const GROUP_ROLE_RANK: Record<GroupRole, number> = {
  OWNER: 3,
  ADMIN: 2,
  MEMBER: 1
}

export function roleAtLeast(role: GroupRole, minimum: GroupRole): boolean {
  return GROUP_ROLE_RANK[role] >= GROUP_ROLE_RANK[minimum]
}

/**
 * Normalize the roster from decrypted metadata. An unknown role becomes MEMBER:
 * a corrupt field must not drop a member from the group.
 */
export function parseGroupMembers(input: unknown): GroupMemberEntry[] {
  if (!Array.isArray(input)) return []
  const out: GroupMemberEntry[] = []
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue
    const rec = raw as Record<string, unknown>
    if (typeof rec.userId !== 'string' || rec.userId.length === 0) continue
    out.push({
      userId: rec.userId,
      role: isGroupRole(rec.role) ? rec.role : 'MEMBER',
      joinedAtGeneration: typeof rec.joinedAtGeneration === 'number' ? rec.joinedAtGeneration : 0,
      // Explicit whitelist: unknown fields never pass the parser.
      profileKey:
        typeof rec.profileKey === 'string' && rec.profileKey.length > 0 ? rec.profileKey : undefined
    })
  }
  return out
}

export type ConversationUi = Conversation & {
  decryptedMetadata?: {
    title?: string
    description?: string
    avatarUrl?: string
    /** Group avatar key and type; `avatarUrl` holds the ciphertext. */
    avatarKey?: string
    avatarType?: string
    authSecret?: string // Stored inside encrypted metadata for participants
  } & Partial<GroupMetadataV2 | GroupMetadataV3>
  // Admin capability for this group, client-local. Sent only as the
  // X-Admin-Token header on admin mutations. Not part of the server model.
  adminToken?: string
}

export type Story = {
  id: StoryId
  senderId: UserId
  encryptedPayload: string
  createdAt: string
  expiresAt: string
  decryptedData?: {
    text?: string
    mediaUrl?: string
    mimeType?: string
    fileKey?: string
  }
}

export interface EncryptedPayload {
  ciphertext: string
  nonce: string
}

export interface AuthJwtPayload {
  id: string
  role?: string
  deviceId?: string
}

export interface DoubleRatchetState {
  KEMs: { publicKey: string; privateKey: string } | null
  KEMr: string | null
  savedCt: string | null
  RK: string | null
  CKs: string | null
  CKr: string | null
  Ns: number
  Nr: number
  PN: number
  skippedKeys?: Record<string, string>
  messageCount?: number
  lastActivityTime?: number
  // Client-side fields (kept by crypto.ts, not read by the worker):
  // - peerSessionConfirmed: the first peer reply decrypted, so stop sending x3dh
  //   in the wrapper (heals a lost msg1).
  // - pendingHandshake: the initial x3dh, resent until confirmed; derivation is
  //   deterministic, so re-deriving is safe.
  // - peerAckedKem: the peer acked this KEMr in the sealed payload, so `ct` may
  //   leave the header.
  peerSessionConfirmed?: boolean
  pendingHandshake?: { initiatorSigningKey: string; initiatorCiphertexts: string; otpkId?: number }
  peerAckedKem?: string
  // v2 braid fields. The worker does not read them (braid state lives in
  // `spqrState.ts`); they ride here so the braid root is ready when v2 is first
  // used without loading the 506 KiB WASM module on every session.
  // - spqrAuthKey: X3DH secret, the braid root both sides derive.
  // - spqrDirection: `A2B` = initiator, `B2A` = receiver.
  spqrAuthKey?: string
  spqrDirection?: 'A2B' | 'B2A'
  // - ratchetVersion: used to send this session.
  // - peerAckRatchetVersion: the version the peer says it can read (sealed
  //   `ackV`) — the only proof accepted.
  ratchetVersion?: 'v1' | 'v2'
  peerAckRatchetVersion?: 'v1' | 'v2' | null
}

// Persistent contact list. Previously derived from conversations.participants at
// runtime, so it vanished on reinstall, on a new device, or when messages hit
// TTL. Stored encrypted in local IndexedDB, backed up as one opaque blob per user
// on the server (the server cannot read it).

/** One contact. Profile data stays ciphertext; profileStore still decrypts it. */
export type ContactRecord = {
  userId: string
  /** Main 1:1 conversation (null = restored contact without one). */
  conversationId: string | null
  /** Cached profile ciphertext; avoids a fetch of /users/:id. */
  encryptedProfile?: string | null
  /** Peer device identity key (X-Wing public, for matching). */
  pqPublicKey?: string
  signingKeyV2?: string | null
  firstSeenAt: number
  lastSeenAt: number
  /** Local alias (UX only, not crypto data). */
  alias?: string
  /** True when the user is blocked locally. */
  blocked?: boolean
}

/**
 * Canonical userId from a polymorphic Participant. Call sites each read a
 * different field, which failed silently, so all of them use this one helper.
 */
export function getParticipantUserId(
  p: Participant | { id?: unknown; userId?: unknown; user?: { id?: unknown } | null }
): string {
  // `||`, not `??`: an empty string must fall through to the next candidate.
  const uid = (p.userId || p.user?.id || p.id) as unknown
  return typeof uid === 'string' ? uid : String(uid ?? '')
}

/** Deterministic order plus an explicit userId list. Frozen at v1. */
export type ContactBundle = {
  v: 1
  contacts: ContactRecord[]
  /** Filters server-side without decryption (userId is not secret). */
  userIds: string[]
}

export function serializeContactBundle(contacts: ContactRecord[]): string {
  const unique = new Map<string, ContactRecord>()
  for (const c of contacts) {
    const prev = unique.get(c.userId)
    // Newest lastSeenAt wins (deterministic on duplicates).
    if (!prev || c.lastSeenAt >= prev.lastSeenAt) unique.set(c.userId, c)
  }
  const sorted = Array.from(unique.values()).sort((a, b) =>
    a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0
  )
  const bundle: ContactBundle = {
    v: 1,
    contacts: sorted,
    userIds: sorted.map((c) => c.userId)
  }
  return JSON.stringify(bundle)
}

/**
 * Corrupt-tolerant parser: a bad bundle must not wipe local contacts, so it
 * fails open to the local data instead.
 */
export function parseContactBundle(raw: string): ContactBundle | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    const obj = parsed as { v?: unknown; contacts?: unknown; userIds?: unknown }
    if (obj.v !== 1 || !Array.isArray(obj.contacts)) return null
    const contacts: ContactRecord[] = []
    for (const c of obj.contacts) {
      if (!c || typeof c !== 'object') continue
      const rec = c as Partial<ContactRecord>
      if (typeof rec.userId !== 'string' || rec.userId.length === 0) continue
      contacts.push({
        userId: rec.userId,
        conversationId: typeof rec.conversationId === 'string' ? rec.conversationId : null,
        encryptedProfile: typeof rec.encryptedProfile === 'string' ? rec.encryptedProfile : null,
        pqPublicKey: typeof rec.pqPublicKey === 'string' ? rec.pqPublicKey : undefined,
        signingKeyV2: typeof rec.signingKeyV2 === 'string' ? rec.signingKeyV2 : null,
        firstSeenAt: typeof rec.firstSeenAt === 'number' ? rec.firstSeenAt : Date.now(),
        lastSeenAt: typeof rec.lastSeenAt === 'number' ? rec.lastSeenAt : Date.now(),
        alias: typeof rec.alias === 'string' ? rec.alias : undefined,
        blocked: rec.blocked === true
      })
    }
    return { v: 1, contacts, userIds: contacts.map((c) => c.userId) }
  } catch {
    return null
  }
}

export interface ISignedPreKey {
  pqKey: string
}

export interface IOneTimePreKey {
  keyId: number
  pqKey: string
}

export interface IDeviceTemplate {
  id: string
  pqIdentityKey: string
  signingKeyV2: string
  signedPreKey: ISignedPreKey | null
}

export interface IPreKeyBundle {
  deviceId: string
  pqIdentityKey: string
  signingKeyV2: string
  signedPreKey: ISignedPreKey | null
  oneTimePreKey?: IOneTimePreKey
}
