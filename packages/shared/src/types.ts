import { z } from 'zod';
import { 
  MinimalUserSchema, 
  IncomingMessageSchema, 
  MinimalConversationSchema,
  RawServerMessageSchema
} from './schemas.js';
import type { UserId, ConversationId, MessageId, StoryId, Pseudonym } from './brands.js';

// 1. Ekspor Branded Types
export type { UserId, ConversationId, MessageId, StoryId };

export type MinimalProfile = {
  id: UserId;
  name?: string;
  username?: string;
  usernameHash?: string;
  avatarUrl?: string | null;
  [key: string]: unknown;
};

// 2. Inferensi Tipe dari Zod Schemas (Single Source of Truth)
export type User = z.infer<typeof MinimalUserSchema> & {
  hasCompletedOnboarding?: boolean;
  usernameHash?: string;
  // [docs/28 §R5] ID publik untuk tautan berbagi, terpisah dari blind index.
  shareId?: string | null;
  autoDestructDays?: number | null;
  systemAlert?: {
    type: 'subscription_expiring';
    daysLeft: number;
  };
};

import { SubscriptionTier } from './constants.js';

export type ProfileUser = {
  id: UserId;
  name?: string;
  username?: string;
  avatarUrl?: string | null;
  encryptedProfile?: string | null;
  /** [docs/44 F] Monotonic; a lower value is stale and must not overwrite. */
  profileVersion?: number;
  pqPublicKey?: string;
  signingKeyV2?: string | null;
  isVerified?: boolean;
  subscriptionTier?: SubscriptionTier;
};

/**
 * [docs/44 A + §44.13 item 3] Aggregate receipt state, client-side only.
 *
 * A receipt batch carries no reader identity (docs/44 §44.13 item 3 decided
 * aggregate-only), so the sender sees one state per message: `DELIVERED` when
 * at least one recipient acknowledged arrival, `READ` when at least one opened
 * it. There is no per-member list: every group member can open the shared
 * group key, so a per-member map would show each member who else read what.
 */
export type MessageReceipt = 'DELIVERED' | 'READ';

export interface SystemMessagePayload {
  type: string;
  conversationId?: string;
  senderId?: string;
  senderDeviceKey?: string;
  deviceId?: string;
  hostPqPk?: string;
  savedCt?: string;
  distributions?: {
    userId: string;
    targetUserId?: string;
    targetDeviceId?: string;
    targetDeviceKey?: string;
    encryptedKey?: string;
    key?: string;
    senderDeviceKey?: string;
  }[];
  targetUserId?: string;
  targetDeviceKey?: string;
  key?: string;
  encryptedKey?: string;
  storyId?: string;
  [key: string]: unknown;
}

export type GroupKeyDistributionPayload = SystemMessagePayload & { type: 'GROUP_KEY_DISTRIBUTION' };
export type SystemKeyRequestPayload = SystemMessagePayload & { type: 'SYSTEM_KEY_REQUEST' };

export type Message = z.infer<typeof IncomingMessageSchema> & {
  tempId?: number;
  type?: 'USER' | 'SYSTEM';
  sender?: { 
    id: UserId; 
    encryptedProfile?: string | null; 
    name?: string; 
    username?: string; 
    avatarUrl?: string | null; 
  };
  imageUrl?: string | null;
  fileUrl?: string | null;
  fileKey?: string | null;
  fileName?: string | null;
  fileType?: string;
  fileSize?: number;
  sessionId?: string | null;
  // [docs/28 Tier 2 — B1] urutan per-conversation; 0/undefined = legacy.
  seq?: number;
  // [docs/28 Tier 2 — B2] waktu kirim PRESISI (ms) — dikirim di dalam ciphertext,
  // bukan kolom server. UI memakai ini bila ada, fallback `createdAt`.
  sentAt?: number;
  createdAt: string;
  error?: boolean;
  preview?: string;
  reactions?: { id: string; emoji: string; userId: UserId; isMessage?: boolean }[];
  optimistic?: boolean;
  repliedTo?: Message;
  repliedToId?: MessageId;
  linkPreview?: unknown;
  duration?: number;
  /**
   * [docs/44 A] Aggregate receipt from decrypted batches only: on a message I
   * sent it means "at least one recipient delivered/read it"; on a message I
   * received, `READ` means I acknowledged it (stops a repeated READ batch).
   */
  receipt?: MessageReceipt;
  status?: 'SENDING' | 'SENT' | 'FAILED';
  deletedAt?: string | Date | null;
  expiresAt?: string | null;
  /**
   * [BUGFIX 2026-10-18] `true` bila pengirim MEMILIH timer auto-delete untuk
   * pesan ini (1 menit/1 jam/24 jam di menu input).
   *
   * `expiresAt` TIDAK cukup untuk menyimpulkan ini: server selalu memberi TTL
   * store-and-forward (14 hari) dan, pada 1:1, menyingkatnya jadi 24 jam begitu
   * pesan di-READ — jadi "ada expiresAt" ≠ "pesan menghapus diri". Nilai ini
   * perjalanan di dalam ciphertext (server tidak melihatnya) lalu dipersist di
   * vault lokal supaya indikator hitung-mundur hanya muncul untuk pesan yang
   * memang auto-delete.
   */
  autoDelete?: boolean;
  isBlindAttachment?: boolean;
  isViewOnce?: boolean;
  isViewed?: boolean;
  isEdited?: boolean;
  isSilent?: boolean;
  isDeletedLocal?: boolean;
  deleteSecret?: string; // Secret for blind authorization of message deletion
};
export type Participant = {
  id: UserId;
  userId?: UserId;
  user?: { 
      id: UserId; 
      pqPublicKey?: string; 
      signingKeyV2?: string | null;
      devices?: { id: string; pqPublicKey?: string | null; signingKeyV2?: string | null }[];
      [key: string]: unknown 
  };
  encryptedProfile?: string | null;
  profileVersion?: number;
  pqPublicKey?: string;
  signingKeyV2?: string | null;
  devices?: { id: string; pqPublicKey?: string | null; signingKeyV2?: string | null }[];
  name?: string;
  username?: string;
  avatarUrl?: string | null;
  role: "ADMIN" | "MEMBER" | "admin" | "member";
  isPinned?: boolean;
  joinedAt?: number;
};

export type Conversation = z.infer<typeof MinimalConversationSchema> & {
  participants: Participant[];
  lastMessage: (Message & { preview?: string }) | null;
  lastUpdated?: number;
  authSecret?: string; // Secret for blind authorization of group management
};

/** version marker — metadata tanpa field ini = v1 (tanpa pseudonym). */
export interface GroupMetadataBase {
  title?: string;
  description?: string;
  avatarUrl?: string;
  participants?: string[];
  /** monotonically increasing per full key/membership rotation. */
  generation: number;
  /** pseudonym (22-char base64url of 16 random bytes) -> userId. */
  pseudonymMap: Record<string, string>;
  /** [T3b] Per-member delivery token (base64url of 16 random bytes) -> userId.
   *  Lives ONLY inside encrypted metadata; server stores the token for the
   *  member it was issued to, without learning the full roster. */
  deliveryTokenMap?: Record<string, string>;
}

// [T1 GROUP PSEUDONYMS — doc 26.2] Per-group sender pseudonyms. The mapping
// `pseudonym -> userId` lives ONLY inside encrypted metadata (v2); the server
// sees opaque `senderId` values that cannot be linked to accounts or across
// groups. Generation bumps on every full key rotation so pre/post-rotation
// messages are unlinkable server-side.
export interface GroupMetadataV2 extends GroupMetadataBase {
  /** version marker — metadata tanpa field ini = v1 (tanpa pseudonym). */
  v: 2;
}

// [T4 GROUP ROSTER v3 — 2026-09-30] Roster keanggotaan hidup DI DALAM
// encrypted metadata (satu sumber kebenaran), mengikuti pola membersV2
// Signal: setiap entri membawa role eksplisit. Server Opaque Mailbox tetap
// tidak tahu siapa anggota grup, role-nya, maupun perubahan keanggotaan —
// hanya melihat blob metadata opaque + blind auth (X-Group-Token).
export type GroupRole = 'OWNER' | 'ADMIN' | 'MEMBER';

export interface GroupMemberEntry {
  /** userId asli anggota (22-char). */
  userId: string;
  role: GroupRole;
  /** generation metadata saat anggota bergabung (audit + ordering). */
  joinedAtGeneration: number;
  /**
   * [PROFILE KEY DISTRIBUTION 2026-10-05] Kunci dekripsi profil anggota
   * (base64), opsi — di-inject penulis metadata dari keychainDb masing-masing
   * (kunci milik sendiri, bukan koleksi orang lain). Kanal distribusi kunci
   * profil untuk anggota pasif (belum pernah kirim pesan). Metadata v2/v3
   * terenkripsi + ditandatangani (XChaCha era key + Ed25519) — server tetap
   * opaque; regenerasi peta pseudonym per rotasi tidak terpengaruh.
   */
  profileKey?: string;
}

export interface GroupMetadataV3 extends GroupMetadataBase {
  /** version marker — metadata v3 membawa roster ber-role. */
  v: 3;
  /** Roster lengkap (termasuk creator sebagai OWNER). */
  members: GroupMemberEntry[];
}

// --- [T4] Role & roster helpers (kontrak lintas client/server) ---

/** Guard role dari input tak terpercaya (metadata terdekripsi / payload). */
export function isGroupRole(value: unknown): value is GroupRole {
  return value === 'OWNER' || value === 'ADMIN' || value === 'MEMBER';
}

/** Urutan hierarki role: OWNER > ADMIN > MEMBER. */
export const GROUP_ROLE_RANK: Record<GroupRole, number> = {
  OWNER: 3,
  ADMIN: 2,
  MEMBER: 1,
};

export function roleAtLeast(role: GroupRole, minimum: GroupRole): boolean {
  return GROUP_ROLE_RANK[role] >= GROUP_ROLE_RANK[minimum];
}

/**
 * Validasi & normalisasi roster v3 dari metadata terdekripsi. Entri tanpa
 * userId valid dibuang; role tidak dikenal → MEMBER (fail-safe, bukan fail
 * closed — anggota tak boleh hilang cuma karena field role korup).
 */
export function parseGroupMembers(input: unknown): GroupMemberEntry[] {
  if (!Array.isArray(input)) return [];
  const out: GroupMemberEntry[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown>;
    if (typeof rec.userId !== 'string' || rec.userId.length === 0) continue;
    out.push({
      userId: rec.userId,
      role: isGroupRole(rec.role) ? rec.role : 'MEMBER',
      joinedAtGeneration:
        typeof rec.joinedAtGeneration === 'number' ? rec.joinedAtGeneration : 0,
      // [PROFILE KEY DISTRIBUTION] Whitelist eksplisit — field asing di luar
      // kontrak metadata tidak pernah lolos parser (sama seperti kontrak v3).
      profileKey: typeof rec.profileKey === 'string' && rec.profileKey.length > 0 ? rec.profileKey : undefined,
    });
  }
  return out;
}

export type ConversationUi = Conversation & {
  decryptedMetadata?: ({
    title?: string;
    description?: string;
    avatarUrl?: string;
    /** [PRIVACY 2026-12-01] kunci + tipe avatar grup terenkripsi (ciphertext di avatarUrl). */
    avatarKey?: string;
    avatarType?: string;
    authSecret?: string; // Stored inside encrypted metadata for participants
  }) & Partial<GroupMetadataV2 | GroupMetadataV3>;
  // [26.9 RBAC] Admin capability token grup ini (client-local, TIDAK pernah
  // dikirim ke server kecuali sebagai header X-Admin-Token saat mutasi admin).
  // Diisi: pembuatan grup (creator/OWNER) atau unseal amplop distribusi
  // pairwise (admin lain). Bukan bagian dari Conversation server.
  adminToken?: string;
};

export type Story = {
  id: StoryId;
  senderId: UserId;
  encryptedPayload: string;
  createdAt: string;
  expiresAt: string;
  decryptedData?: {
    text?: string;
    mediaUrl?: string;
    mimeType?: string;
    fileKey?: string;
  };
};

export interface EncryptedPayload {
  ciphertext: string;
  nonce: string;
}

export interface AuthJwtPayload {
  id: string;
  role?: string;
  deviceId?: string; // Sekarang resmi menjadi bagian dari JWT Payload aplikasi
}

export interface DoubleRatchetState {
  KEMs: { publicKey: string; privateKey: string } | null;
  KEMr: string | null;
  savedCt: string | null;
  RK: string | null;
  CKs: string | null;
  CKr: string | null;
  Ns: number;
  Nr: number;
  PN: number;
  skippedKeys?: Record<string, string>;
  messageCount?: number;
  lastActivityTime?: number;
  // [DR PROTOCOL 2026-10-05] Bidang klien-side (dipelihara crypto.ts, tidak
  // dibaca worker):
  //  - peerSessionConfirmed: balasan peer pertama sudah berhasil didekripsi →
  //    pengirim berhenti menyertakan x3dh di wrapper (self-heal msg1 hilang).
  //  - pendingHandshake: salinan x3dh awal sesi — dikirim ulang sampai
  //    terkonfirmasi; derivation deterministik membuat re-derive aman.
  //  - peerAckedKem: KEMr peer yang di-ack via payload terenkripsi → pengirim
  //    boleh menghilangkan `ct` (1120B) dari header saat ack = chain saat ini.
  peerSessionConfirmed?: boolean;
  pendingHandshake?: { initiatorSigningKey: string; initiatorCiphertexts: string; otpkId?: number };
  peerAckedKem?: string;
  // [docs/33 §33.7 — jalur versi paralel] Bidang klien untuk jalur v2 (braid
  // SPQR). Worker TIDAK membacanya (state braid hidup di baris terpisah,
  // `spqrState.ts`); ia hanya menumpang di baris state DR supaya akar braid
  // tersedia saat v2 pertama dipakai (modul WASM 506 KiB jadi muat malas,
  // bukan biaya setiap sesi). Baris state sendiri sudah ter-seal `ENC1:`.
  //  - spqrAuthKey: rahasia X3DH (`sk`) base64url — akar braid yang sama di
  //    kedua sisi (pengirim & penerima menurunkannya dari handshake yang sama).
  //  - spqrDirection: peran braid (`A2B` = inisiator, `B2A` = penerima).
  spqrAuthKey?: string;
  spqrDirection?: 'A2B' | 'B2A';
  //  - ratchetVersion: versi yang dipakai untuk MENGIRIM di sesi ini
  //    (`v2` = braid SPQR); diputuskan `spqrNegotiation.resolveOutboundRatchetVersion`.
  //  - peerAckRatchetVersion: versi yang peer nyatakan bisa dibaca (`ackV` di
  //    payload ter-seal) — satu-satunya bukti yang dianggap sah.
  ratchetVersion?: 'v1' | 'v2';
  peerAckRatchetVersion?: 'v1' | 'v2' | null;
}

// ============================================================================
// [CONTACT STORE — P1 2026-10-05] Daftar "user yang pernah bertukar pesan"
// ============================================================================
// Sumber daftar kontak yang persisten (sebelumnya murni derivasi
// conversations.participants di runtime — hilang saat reinstall / device baru
// / pesan TTL habis). Disimpan: (a) lokal IndexedDB per-peer terenkripsi
// (ENC1: at-rest), (b) backup lintas device sebagai SATU blob opaque per user
// di server (encryptedContactBundle, server tidak bisa membaca isinya).

/**
 * Sumber kebenaran sebuah kontak. Data profil (encryptedProfile) tetap
 * ciphertext — dekripsi profil tetap jalur profileStore seperti biasa.
 */
export type ContactRecord = {
  userId: string;
  /** Percakapan 1:1 utama (null = kontak tanpa conv aktif, mis. hasil restore). */
  conversationId: string | null;
  /** Ciphertext profile peer (dipakai ulang tanpa harus fetch /users/:id). */
  encryptedProfile?: string | null;
  /** Device identity key peer (X-Wing publik, untuk pencocokan). */
  pqPublicKey?: string;
  signingKeyV2?: string | null;
  firstSeenAt: number;
  lastSeenAt: number;
  /** Alias lokal (mis. profile cache) — pilihan UX, bukan data kripto. */
  alias?: string;
  /** true bila user ini diblokir lokal. */
  blocked?: boolean;
};

/**
 * Ambil userId kanonik dari Participant. Tipe Participant sengaja polimorfik
 * (id | userId | user.id — semua opsional kecuali id), tapi banyak call-site
 * lama membaca field berbeda-beda → sumber bug silent. SATU normalisasi di sini
 * dipakai semua pemakai daftar kontak/story/grup.
 */
export function getParticipantUserId(p: Participant | { id?: unknown; userId?: unknown; user?: { id?: unknown } | null }): string {
  // Rantai || (bukan ??) sengaja: userId kosong-string harus jatuh ke kandidat
  // berikutnya — persis semantik call-site legacy (`extP.userId || extP.user?.id || extP.id`).
  const uid = (p.userId || p.user?.id || p.id) as unknown;
  return typeof uid === 'string' ? uid : String(uid ?? '');
}

/**
 * Serializer bundle backup: urutan deterministik + daftar userId eksplisit.
 * Format dibekukan (v1) — jangan ubah struktur tanpa versi baru.
 */
export type ContactBundle = {
  v: 1;
  contacts: ContactRecord[];
  /** Gampang filter server-side TANPA decrypt (userId bukan rahasia). */
  userIds: string[];
};

export function serializeContactBundle(contacts: ContactRecord[]): string {
  const unique = new Map<string, ContactRecord>();
  for (const c of contacts) {
    const prev = unique.get(c.userId);
    // Baris dengan lastSeenAt terbaru menang (deterministik bila duplikat).
    if (!prev || c.lastSeenAt >= prev.lastSeenAt) unique.set(c.userId, c);
  }
  const sorted = Array.from(unique.values()).sort((a, b) =>
    a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0
  );
  const bundle: ContactBundle = {
    v: 1,
    contacts: sorted,
    userIds: sorted.map(c => c.userId)
  };
  return JSON.stringify(bundle);
}

/**
 * Parser bundle yang TAHAN CORRUPT: bundle tidak valid tidak boleh menghapus
 * kontak lokal (fail-open ke data lokal, bukan wipe).
 */
export function parseContactBundle(raw: string): ContactBundle | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = parsed as { v?: unknown; contacts?: unknown; userIds?: unknown };
    if (obj.v !== 1 || !Array.isArray(obj.contacts)) return null;
    const contacts: ContactRecord[] = [];
    for (const c of obj.contacts) {
      if (!c || typeof c !== 'object') continue;
      const rec = c as Partial<ContactRecord>;
      if (typeof rec.userId !== 'string' || rec.userId.length === 0) continue;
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
      });
    }
    return { v: 1, contacts, userIds: contacts.map(c => c.userId) };
  } catch {
    return null;
  }
}

export interface ISignedPreKey {
  pqKey: string;
}

export interface IOneTimePreKey {
  keyId: number;
  pqKey: string;
}

export interface IDeviceTemplate {
  id: string;
  pqIdentityKey: string;
  signingKeyV2: string;
  signedPreKey: ISignedPreKey | null;
}

export interface IPreKeyBundle {
  deviceId: string;
  pqIdentityKey: string;
  signingKeyV2: string;
  signedPreKey: ISignedPreKey | null;
  oneTimePreKey?: IOneTimePreKey;
}
