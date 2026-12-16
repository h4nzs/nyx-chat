// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { 
  asUserId,
  asConversationId,
  asMessageId,
  type RawServerMessage, 
  type Conversation, 
  type Participant, 
  type MinimalProfile
} from '@nyx/shared';
import { openAtRest } from './atRestSecrets.js';
import { decodeMessageContent } from './messageContent.js';

// repliedToId is sealed at rest; the mapper always blanks it and the read path fills it after unsealing.
export async function resolveRepliedToId(stored: string | null | undefined): Promise<string | null> {
  if (!stored) return null;
  return openAtRest(stored);
}

export { 
  asUserId,
  asConversationId,
  asMessageId,
  type RawServerMessage, 
  type Conversation, 
  type Participant, 
  type MinimalProfile
};

export interface PrismaUserProfileInput {
  id: string;
  usernameHash?: string | null;
  encryptedProfile?: string | null;
  profileVersion?: number | null;
  pqPublicKey?: string | null;
  signingKeyV2?: string | null;
  devices?: { id: string; pqPublicKey?: Uint8Array | null; signingKeyV2?: Uint8Array | null }[] | null;
}
export interface PrismaParticipantInput {
  id: string;
  userId: string;
  role: string;
  isPinned?: boolean;
  joinedAt?: Date | string;
  user?: PrismaUserProfileInput | null; 
}

export interface PrismaMessageInput {
  id: string;
  tempId?: number | null;
  type?: string;
  conversationId: string;
  senderId: string | null;
  content?: string | Uint8Array | null;
  fileKey?: string | null;
  sessionId?: string | null;
  encryptedSessionKey?: string | null;
  seq?: number | null;
  createdAt: Date | string;
  expiresAt?: Date | string | null;
  isViewOnce?: boolean | null;
  repliedToId?: string | null;
  sender?: PrismaUserProfileInput | null; 
  repliedTo?: PrismaMessageInput | null;  
}

export interface PrismaConversationInput {
  id: string;
  type?: string | null;
  // GroupState is the group flag; isGroup/encryptedMetadata are no longer columns.
  groupState?: { encryptedMetadata?: string | null } | null;
  creatorId?: string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
  participants?: PrismaParticipantInput[]; 
}

export type RawConversationData = PrismaConversationInput;
export type UserWithDevices = PrismaUserProfileInput;

export interface HoistedDevice {
  id: string;
  pqPublicKey: string;
  signingKeyV2: string;
}

export interface HoistedUser extends Omit<UserWithDevices, 'devices'> {
  devices?: HoistedDevice[] | null;
  pqPublicKey?: string | null;
  signingKeyV2?: string | null;
}

export function hoistKeys(user: UserWithDevices): HoistedUser {
  if (!user.devices || user.devices.length === 0) return user as HoistedUser;
  
  const mappedDevices = user.devices.map(d => ({
    ...d,
    pqPublicKey: d.pqPublicKey ? Buffer.from(d.pqPublicKey as Uint8Array).toString('base64url') : '',
    signingKeyV2: d.signingKeyV2 ? Buffer.from(d.signingKeyV2 as Uint8Array).toString('base64url') : ''
  }));

  const primaryDevice = mappedDevices[0];
  return {
    ...user,
    devices: mappedDevices,
    pqPublicKey: primaryDevice?.pqPublicKey,
    signingKeyV2: primaryDevice?.signingKeyV2
  };
}

export type HoistedParticipant = Omit<PrismaParticipantInput, 'user'> & { user?: HoistedUser | null };
export type HoistedConversation = Omit<RawConversationData, 'participants'> & { participants?: HoistedParticipant[] };

export function hoistConvoKeys(convo: RawConversationData): HoistedConversation {
  return {
    ...convo,
    participants: convo.participants?.map(p => ({
      ...p,
      user: p.user ? hoistKeys(p.user as UserWithDevices) : null
    }))
  };
}

export const toMinimalProfile = (user: PrismaUserProfileInput): MinimalProfile => ({
  id: asUserId(user.id),
  username: '', 
  usernameHash: user.usernameHash ?? '',
  name: '',
  avatarUrl: null,
  encryptedProfile: user.encryptedProfile,
  profileVersion: user.profileVersion ?? 0,
});

export const toParticipant = (p: HoistedParticipant): Participant => ({
  id: asUserId(p.userId || p.user?.id || p.id),
  userId: asUserId(p.userId || p.user?.id || p.id),
  role: (p.role === 'ADMIN' || p.role === 'MEMBER' || p.role === 'admin' || p.role === 'member') ? p.role as Participant['role'] : 'MEMBER',
  isPinned: p.isPinned ?? false,
  encryptedProfile: p.user?.encryptedProfile ?? undefined,
  profileVersion: p.user?.profileVersion ?? undefined,
  pqPublicKey: p.user?.pqPublicKey ?? undefined,
  signingKeyV2: p.user?.signingKeyV2 ?? undefined,
  devices: p.user?.devices ?? undefined,
});

// One unparsable date must not turn a whole read into a 500.
const safeDate = (d: unknown): string => {
  const parsed = d instanceof Date ? d : new Date(d as string | number);
  return Number.isNaN(parsed.getTime()) ? new Date(0).toISOString() : parsed.toISOString();
};

export const toConversation = (conv: HoistedConversation): Conversation => ({
  id: asConversationId(conv.id),
  isGroup: conv.groupState != null || conv.type === 'GROUP',
  encryptedMetadata: conv.groupState?.encryptedMetadata ?? undefined,
  creatorId: conv.creatorId ? asUserId(conv.creatorId) : undefined,
  createdAt: safeDate(conv.createdAt),
  updatedAt: safeDate(conv.updatedAt),
  participants: conv.participants ? conv.participants.map(toParticipant) : [],
  unreadCount: 0,
  lastMessage: null,
  encryptionMode: 'SENDER_KEY',
  activePqDeviceId: undefined,
});

export const toRawServerMessage = (msg: PrismaMessageInput): RawServerMessage => ({
  id: asMessageId(msg.id),
  tempId: msg.tempId ?? undefined,
  type: (msg.type === 'USER' || msg.type === 'SYSTEM') ? msg.type : 'USER',
  conversationId: asConversationId(msg.conversationId),
  senderId: asUserId(msg.senderId || ''),
  sender: msg.sender ? toMinimalProfile(msg.sender) : undefined,
  content: decodeMessageContent(msg.content, msg.type === 'SYSTEM' ? 'SYSTEM' : 'USER'),
  fileKey: msg.fileKey,
  sessionId: msg.sessionId,
  encryptedSessionKey: msg.encryptedSessionKey,
  seq: typeof msg.seq === 'number' ? msg.seq : undefined,
  createdAt: safeDate(msg.createdAt),
  expiresAt: msg.expiresAt ? safeDate(msg.expiresAt) : undefined,
  isViewOnce: msg.isViewOnce ?? false,
  repliedToId: undefined,
  repliedTo: msg.repliedTo ? toRawServerMessage(msg.repliedTo) : undefined,
});