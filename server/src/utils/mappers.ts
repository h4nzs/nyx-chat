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

/**
 * [docs/28 Tier 2 — 2.2] `Message.repliedToId` disimpan **TER-SEAL** (`sealAtRest`).
 * Tujuan: dump DB tidak memuat edge balasan (graf siapa membalas siapa). Server
 * membukanya saat READ (util ini). Mapper TIDAK boleh mengirim nilai ter-seal ke
 * klien — karena itu `toRawServerMessage` selalu mengosongkan `repliedToId` dan
 * pemanggil read yang mengisinya kembali setelah di-unseal.
 *
 * [2026-10 legacy purge] Fallback "nilai apa adanya" dibuang — semua baris
 * sudah ter-seal.
 */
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

// --- 1. DEFINISI INPUT (Aman & Sesuai E2EE Schema) ---

export interface PrismaUserProfileInput {
  id: string;
  usernameHash?: string | null; // Sesuai schema baru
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
  joinedAt?: Date | string; // Bisa Date atau ISO String
  user?: PrismaUserProfileInput | null; 
}

export interface PrismaMessageInput {
  id: string;
  tempId?: number | null;
  type?: string;
  conversationId: string;
  senderId: string | null;
  // [C7] bytea (Buffer) dari Prisma; string tetap diterima agar fake test dan
  // pemanggil lama tidak memecah kontrak mapper.
  content?: string | Uint8Array | null;
  fileKey?: string | null;
  sessionId?: string | null;
  encryptedSessionKey?: string | null;
  // [docs/28 Tier 2 — B1] seq urutan per-conversation. Wajib terisi untuk semua
  // baris (server menetapkannya saat create).
  seq?: number | null;
  createdAt: Date | string; // Bisa Date atau ISO String
  expiresAt?: Date | string | null; // Bisa Date atau ISO String
  isViewOnce?: boolean | null;
  repliedToId?: string | null;
  sender?: PrismaUserProfileInput | null; 
  repliedTo?: PrismaMessageInput | null;  
}

export interface PrismaConversationInput {
  id: string;
  type?: string | null;
  // [docs/44 J1] Group columns live on `GroupState`; the relation doubles as the
  // group flag. `isGroup`/`encryptedMetadata` are no longer columns.
  groupState?: { encryptedMetadata?: string | null } | null;
  creatorId?: string | null;
  createdAt: Date | string; // Bisa Date atau ISO String
  updatedAt: Date | string; // Bisa Date atau ISO String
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

// --- 2. MAPPER FUNCTIONS ---

export const toMinimalProfile = (user: PrismaUserProfileInput): MinimalProfile => ({
  id: asUserId(user.id),
  username: '', 
  usernameHash: user.usernameHash ?? '',
  name: '', // Selalu kosong dari server, didekripsi di klien
  avatarUrl: null, // Selalu null dari server, didekripsi di klien
  encryptedProfile: user.encryptedProfile,
  profileVersion: user.profileVersion ?? 0,
});

export const toParticipant = (p: HoistedParticipant): Participant => ({
  // Frontend butuh `id` yang merepresentasikan User ID, bukan Participant ID!
  id: asUserId(p.userId || p.user?.id || p.id),
  userId: asUserId(p.userId || p.user?.id || p.id),
  role: (p.role === 'ADMIN' || p.role === 'MEMBER' || p.role === 'admin' || p.role === 'member') ? p.role as Participant['role'] : 'MEMBER',
  isPinned: p.isPinned ?? false,
  // Hapus name/username/avatarUrl yang tidak aman, klien akan mendekripsi encryptedProfile
  encryptedProfile: p.user?.encryptedProfile ?? undefined,
  profileVersion: p.user?.profileVersion ?? undefined,
  pqPublicKey: p.user?.pqPublicKey ?? undefined,
  signingKeyV2: p.user?.signingKeyV2 ?? undefined,
  devices: p.user?.devices ?? undefined,
});

// [BUGFIX 2026-10-01] Guard invalid/undefined date — caller yang melewatkan
// record parsial tidak boleh membuat seluruh endpoint 500
// ("RangeError: Invalid time value" di Date.toISOString).
const safeDate = (d: unknown): string => {
  const parsed = d instanceof Date ? d : new Date(d as string | number);
  return Number.isNaN(parsed.getTime()) ? new Date(0).toISOString() : parsed.toISOString();
};

export const toConversation = (conv: HoistedConversation): Conversation => ({
  id: asConversationId(conv.id),
  isGroup: conv.groupState != null || conv.type === 'GROUP',
  encryptedMetadata: conv.groupState?.encryptedMetadata ?? undefined,
  creatorId: conv.creatorId ? asUserId(conv.creatorId) : undefined,
  // FIX: Aman memanggil toISOString meski input aslinya sudah berupa string.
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
  // NOTE: `ciphertext` (duplikat `content`) dihapus — payload relay turun ~50%.
  content: decodeMessageContent(msg.content, msg.type === 'SYSTEM' ? 'SYSTEM' : 'USER'),
  fileKey: msg.fileKey,
  sessionId: msg.sessionId,
  encryptedSessionKey: msg.encryptedSessionKey,
  // [docs/28 Tier 2 — B1] seq = penentu urutan per-conversation.
  seq: typeof msg.seq === 'number' ? msg.seq : undefined,
  // Same guard as `toConversation`: one unparsable date must not turn a whole
  // read into a 500 (`RangeError: Invalid time value`).
  createdAt: safeDate(msg.createdAt),
  expiresAt: msg.expiresAt ? safeDate(msg.expiresAt) : undefined,
  isViewOnce: msg.isViewOnce ?? false,
  // [docs/28 Tier 2 — 2.2] SELALU kosong: kolomnya ter-seal, jangan bocorkan ke
  // klien. Pemanggil read mengisi ulang setelah `resolveRepliedToId`.
  repliedToId: undefined,
  repliedTo: msg.repliedTo ? toRawServerMessage(msg.repliedTo) : undefined,
});