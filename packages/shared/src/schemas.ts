import { z } from 'zod';
import { asUserId, asConversationId, asMessageId, asStoryId } from './brands.js';

// CSP-KETAT: Zod 4 default memakai JIT (Function()/eval) untuk kompilasi schema.
// Prod memakai CSP script-src TANPA 'unsafe-eval' — mode jitless wajib diaktifkan
// DI SINI (di modul tempat schema dibuat) agar tidak bergantung pada urutan
// evaluasi chunk/import.
//
// NOTE: TIDAK memakai zod.config() — package zod berlabel `sideEffects: false`
// sehingga panggilan itu DI-TREE-SHAKE di build production (terbukti di prod).
// Mutasi langsung ke globalThis tidak bisa dihilangkan bundler.
// Mutasi (bukan replace) — zod memegang referensi objek yang sama.
type ZodGlobalConfig = { jitless?: boolean };
const zodGlobal = globalThis as unknown as { __zod_globalConfig?: ZodGlobalConfig };
if (!zodGlobal.__zod_globalConfig) zodGlobal.__zod_globalConfig = {};
zodGlobal.__zod_globalConfig.jitless = true;

// --- Validasi Kriptografi Khusus ---
// Memastikan string hanya berisi karakter Base64 atau URL-Safe Base64 yang valid (dan max len wajar)
export const Base64StringSchema = z.string().regex(/^[A-Za-z0-9+/_-]+={0,2}$/, 'Invalid base64/base64url format').max(1000000, 'Payload too large');
export const PayloadStringSchema = z.string().max(1000000, 'Payload too large');

// --- Base ID Schemas (Transforming to Branded Types) ---
export const UserIdSchema = z.string().min(1).transform((val) => asUserId(val));
export const ConversationIdSchema = z.string().min(1).transform((val) => asConversationId(val));
export const MessageIdSchema = z.string().min(1).transform((val) => asMessageId(val));
export const StoryIdSchema = z.string().min(1).transform((val) => asStoryId(val));

// --- Minimal Shared Schemas ---
// Digunakan sebagai pondasi awal sebelum kita memvalidasi seluruh entitas
export const EncryptionModeEnum = z.enum(['SENDER_KEY', 'PQ_DR', 'SPQR']);
export type EncryptionMode = z.infer<typeof EncryptionModeEnum>;

import { SubscriptionTier } from './constants.js';

export const MinimalUserSchema = z.object({
  id: UserIdSchema,
  username: z.string().optional(),
  name: z.string().optional(),
  avatarUrl: z.string().nullable().optional(),
  encryptedProfile: Base64StringSchema.nullable().optional(),
  profileVersion: z.number().int().nonnegative().optional(),
  role: z.string().optional(),
  isVerified: z.boolean().optional(),
  subscriptionTier: z.nativeEnum(SubscriptionTier).optional(),
}).passthrough();

export const MinimalConversationSchema = z.object({
  id: ConversationIdSchema,
  isGroup: z.boolean().default(false),
  encryptedMetadata: PayloadStringSchema.nullable().optional(),
  creatorId: UserIdSchema.nullable().optional(),
  updatedAt: z.preprocess((val) => { if (val == null) return undefined; try { const d = new Date(val as string | number | Date); return isNaN(d.getTime()) ? undefined : d.toISOString(); } catch { return undefined; } }, z.string().optional()),
  unreadCount: z.number().default(0),
  keyRotationPending: z.boolean().optional(),
  requiresKeyRotation: z.boolean().optional(),
  encryptionMode: EncryptionModeEnum.default('SENDER_KEY'),
  activePqDeviceId: z.string().nullable().optional(),
}).passthrough();

export const ParticipantSchema = z.object({
  id: UserIdSchema,
  userId: UserIdSchema.optional(),
  user: z.object({
    id: UserIdSchema,
    pqPublicKey: z.string().optional(),
    signingKeyV2: z.string().nullable().optional(),
  }).passthrough().optional(),
  encryptedProfile: Base64StringSchema.nullable().optional(),
  profileVersion: z.number().int().nonnegative().optional(),
  pqPublicKey: z.string().optional(),
  signingKeyV2: z.string().nullable().optional(),
  devices: z.array(z.object({
    id: z.string(),
    pqPublicKey: z.string().nullable().optional(),
    signingKeyV2: z.string().nullable().optional()
  })).optional(),
  role: z.enum(["ADMIN", "MEMBER", "admin", "member"]),
  isPinned: z.boolean().optional()
});

export const ConversationSchema = MinimalConversationSchema.extend({
  participants: z.array(ParticipantSchema),
  lastMessage: z.lazy(() => IncomingMessageSchema).nullable(),
  lastUpdated: z.number().optional()
}).passthrough();

export const ConversationUiSchema = ConversationSchema.extend({
  decryptedMetadata: z.object({
    title: z.string().optional(),
    description: z.string().optional(),
    avatarUrl: z.string().optional(),
    avatarKey: z.string().optional(),
    avatarType: z.string().optional()
  }).optional()
}).passthrough();

/** [AUDIT TTL] Umur maksimum pesan store-and-forward — sama dengan default. */
export const MAX_MESSAGE_TTL_SECONDS = 14 * 24 * 60 * 60

/** Bentuk ID pengguna yang boleh masuk daftar target (uuid/nanoid). */
const userIdShape = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)

export const MessageSendPayloadSchema = z.object({
  conversationId: z.string().min(1),
  content: z.string().min(1),
  sessionId: z.string().optional(),
  tempId: z.number().int().optional(),
  // [AUDIT TTL] Tolak expiresAt di luar 14 hari (dan nilai tak terparse).
  expiresAt: z.string().datetime().refine((value) => {
    const ms = Date.parse(value)
    return Number.isFinite(ms) && ms <= Date.now() + MAX_MESSAGE_TTL_SECONDS * 1000
  }, { message: `expiresAt exceeds maximum TTL (${MAX_MESSAGE_TTL_SECONDS}s)` }).optional(),
  pushPayloads: z.record(z.string(), z.string()).optional(),
  repliedToId: z.string().optional(),
  isViewOnce: z.boolean().optional(),
  targetRecipients: z.array(userIdShape).max(500).optional(), // Hard limit of 500 recipients
  deleteSecret: z.string().optional(),
  // [T1 GROUP PSEUDONYMS] Opaque per-group sender id (doc 26.2). Group senders
  // supply this instead of letting the server bind the authenticated userId;
  // server stores it verbatim in Message.senderId. Absent → legacy behavior.
  senderPseudonym: z.string().regex(/^[A-Za-z0-9_-]{22}$/).optional(),
  // [T3b DELIVERY TOKENS] Map userId -> delivery token, piggybacked on invite
  // messages so the server can register (conversation, token) rows for offline
  // discovery without learning the roster beyond routing rows.
  // [T3b] Key = userId, value = token (Zod 4: argumen pertama z.record = schema KEY).
  targetDeliveryTokens: z.record(userIdShape, z.string().regex(/^[A-Za-z0-9_-]{43}$/)).optional()
});

export const IncomingMessageSchema = z.object({
  id: MessageIdSchema,
  conversationId: ConversationIdSchema,
  senderId: UserIdSchema,
  content: PayloadStringSchema.optional().nullable(),
  timestamp: z.preprocess((val) => { if (val == null) return undefined; try { const d = new Date(val as string | number | Date); return isNaN(d.getTime()) ? undefined : d.toISOString(); } catch { return undefined; } }, z.string().optional()),
  createdAt: z.preprocess((val) => {
    if (val === null || val === undefined) return undefined;
    
    // ✅ FIX: Lindungi toISOString() dari Date yang invalid (Invalid Date / NaN)
    if (val instanceof Date) {
      return Number.isNaN(val.getTime()) ? String(val) : val.toISOString();
    }
    
    if (typeof val === 'number') {
      const d = new Date(val);
      return Number.isNaN(d.getTime()) ? String(val) : d.toISOString();
    }
    
    if (typeof val === 'string') return val;
    return String(val); // Fallback ke string agar bisa dicek oleh refine
  }, z.string().default(() => new Date().toISOString()).refine((val) => !isNaN(Date.parse(val)), {
    message: "Invalid date format",
  })),
}).passthrough();

// --- WebRTC Signaling Schemas ---
export const WebRTCSignalTypeSchema = z.enum(['request', 'accept', 'offer', 'answer', 'ice-candidate', 'end', 'reject']);

// [docs/30 §30.9 WS-E(2)] Alamat relay panggilan: token buram 24 byte
// (base64url, 32 karakter) yang diterbitkan server per sesi. Dipakai sebagai
// `from`/`to` signaling menggantikan userId supaya paket relay, log, dan
// pub/sub tidak pernah memuat identifier jangka panjang. Bentuknya ketat:
// userId yang dikirim klien lama ditolak, bukan dianggap token.
export const CALL_RELAY_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32}$/;
export const CallRelayTokenSchema = z
  .string()
  .regex(CALL_RELAY_TOKEN_PATTERN, 'invalid_call_relay_token');

export const WebRTCSignalingSchema = z.object({
  type: WebRTCSignalTypeSchema,
  from: CallRelayTokenSchema,
  // Using passthrough because payload is often an encrypted string during 'webrtc:secure_signal' 
  // but could be object if not fully encrypted at the transport layer
  payload: z.unknown().optional(), 
}).passthrough();

const RawServerMessageBaseSchema = z.object({
  id: z.string(),
  tempId: z.union([z.string(), z.number()]).optional(),
  type: z.enum(['USER', 'SYSTEM']).optional(),
  conversationId: z.string(),
  senderId: z.string(),
  sender: z.object({
    id: z.string(),
    encryptedProfile: Base64StringSchema.nullable().optional(),
    name: z.string().optional(),
    username: z.string().optional(),
    avatarUrl: z.string().nullable().optional(),
  }).optional(),
  content: PayloadStringSchema.optional().nullable(),
  fileUrl: z.string().nullable().optional(),
  fileKey: Base64StringSchema.nullable().optional(),
  fileName: z.string().nullable().optional(),
  fileType: z.string().optional(),
  fileSize: z.number().optional(),
  isBlindAttachment: z.boolean().optional(),
  sessionId: z.string().nullable().optional(),
  encryptedSessionKey: PayloadStringSchema.optional().nullable(),
  // [docs/28 Tier 2 — B1] Sequence per-conversation (urutan tak lagi bergantung
  // pada jam dinding). Optional agar baris/klien legacy tetap valid.
  seq: z.number().optional(),
  createdAt: z.string(),
  repliedToId: z.string().optional(),
  linkPreview: z.unknown().optional(),
  expiresAt: z.string().nullable().optional(),
  isViewOnce: z.boolean().optional(),
});

// 2. Ekstrak tipe TypeScript-nya dan tambahkan properti rekursif (repliedTo)
export type RawServerMessage = z.infer<typeof RawServerMessageBaseSchema> & {
  repliedTo?: RawServerMessage; // Rekursi aman di level TypeScript
};

// 3. Gabungkan schema dasar dengan properti rekursif menggunakan .extend()
// Perhatikan penggunaan tipe <RawServerMessage> tanpa 'any'!
export const RawServerMessageSchema: z.ZodType<RawServerMessage> = RawServerMessageBaseSchema.extend({
  repliedTo: z.lazy(() => RawServerMessageSchema.optional()),
});

// --- Local Database Schemas ---
export const ShadowVaultMessageSchema = z.object({
  id: MessageIdSchema,
  conversationId: ConversationIdSchema,
  senderId: UserIdSchema,
  content: PayloadStringSchema.optional().nullable(),
  createdAt: z.preprocess((val) => {
      if (val === null || val === undefined) return undefined;

      // ✅ FIX: Lindungi toISOString() dari Date yang invalid (Invalid Date / NaN)
      if (val instanceof Date) {
        return Number.isNaN(val.getTime()) ? String(val) : val.toISOString();
      }

      if (typeof val === 'number') {
        const d = new Date(val);
        return Number.isNaN(d.getTime()) ? String(val) : d.toISOString();
      }

      if (typeof val === 'string') return val;
      return String(val); // Fallback ke string agar bisa dicek oleh refine
    }, z.string().default(() => new Date().toISOString()).refine((val) => !isNaN(Date.parse(val)), {
      message: "Invalid date format",
  })),
  status: z.enum(['sending', 'sent', 'delivered', 'read', 'failed']).optional().default('sent'),
  repliedToId: z.string().optional(),
  repliedTo: z.string().optional(),
  senderName: z.string().optional(),
  senderUsername: z.string().optional(),
  senderAvatarUrl: z.string().optional(),
  isViewOnce: z.boolean().optional(),
  isDeletedLocal: z.boolean().optional(),
  fileMeta: z.string().optional(),
  expiresAt: z.string().nullable().optional(),
  // [docs/28 Tier 2 — B2] waktu kirim presisi (dari ciphertext) — dipersist lokal
  // agar tampilan tetap presisi setelah reload (server hanya punya createdAt kasar).
  sentAt: z.number().optional(),
}).passthrough();

// --- Transport Payload Schemas ---
export const DistributeKeysPayloadSchema = z.object({
  conversationId: z.string().min(1),
  keys: z.array(z.object({
    userId: z.string(),
    targetDeviceId: z.string().optional(),
    targetDeviceKey: z.string().optional(),
    key: z.string(),
    senderDeviceKey: z.string().optional(),
    drHeader: z.any().optional()
  }))
});

export const KeyRequestPayloadSchema = z.object({
  conversationId: z.string().min(1),
  sessionId: z.string().min(1),
  targetId: z.string().optional(),
  requesterId: z.string().optional(),
  requesterPqPublicKey: z.string().optional(),
  requesterDeviceId: z.string().optional(),
});

export const GroupKeyRequestPayloadSchema = z.object({
  conversationId: z.string().min(1),
  targetSenderId: z.string().optional(),
  targetDeviceKey: z.string().optional(),
  requesterId: z.string().optional(),
  requesterDeviceId: z.string().optional(),
});

export const KeyFulfillmentPayloadSchema = z.object({
  requesterId: z.string().min(1),
  conversationId: z.string().min(1),
  sessionId: z.string().optional(),
  encryptedKey: z.string().min(1),
  targetDeviceId: z.string().optional(),
  senderDeviceKey: z.string().optional(),
  drHeader: z.any().optional(),
});

export const PushVerifyPayloadSchema = z.object({
  endpoint: z.string().min(1).max(2048),
  // 32 random bytes as hex; anything else never matches a stored challenge.
  challenge: z.string().regex(/^[0-9a-f]{64}$/),
});

export const PushSubscribePayloadSchema = z.object({
  // [AUDIT push SSRF] Endpoint harus lolos allowlist provider di server.
  // Batas panjang di sini mencegah body socket besar disegel lalu disimpan.
  endpoint: z.string().min(1).max(2048),
  keys: z.object({
    p256dh: z.string().min(1).max(256),
    auth: z.string().min(1).max(64)
  })
});
