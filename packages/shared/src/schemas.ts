// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { z } from 'zod'
import { asUserId, asConversationId, asMessageId, asStoryId } from './brands.js'

// CSP: Zod 4 compiles schemas with JIT (eval), and prod has no 'unsafe-eval'.
// Set jitless here, in the module that builds the schemas, so the order of
// chunk evaluation cannot matter.
// Do not use zod.config(): zod declares `sideEffects: false`, so the call is
// tree-shaken in prod builds. A direct globalThis mutation survives the bundler.
// Mutate, do not replace: zod holds a reference to the same object.
type ZodGlobalConfig = { jitless?: boolean }
const zodGlobal = globalThis as unknown as { __zod_globalConfig?: ZodGlobalConfig }
if (!zodGlobal.__zod_globalConfig) zodGlobal.__zod_globalConfig = {}
zodGlobal.__zod_globalConfig.jitless = true

// Base64 or base64url characters only, with a sane length cap.
export const Base64StringSchema = z
  .string()
  .regex(/^[A-Za-z0-9+/_-]+={0,2}$/, 'Invalid base64/base64url format')
  .max(1000000, 'Payload too large')
export const PayloadStringSchema = z.string().max(1000000, 'Payload too large')

export const UserIdSchema = z
  .string()
  .min(1)
  .transform((val) => asUserId(val))
export const ConversationIdSchema = z
  .string()
  .min(1)
  .transform((val) => asConversationId(val))
export const MessageIdSchema = z
  .string()
  .min(1)
  .transform((val) => asMessageId(val))
export const StoryIdSchema = z
  .string()
  .min(1)
  .transform((val) => asStoryId(val))

export const EncryptionModeEnum = z.enum(['SENDER_KEY', 'PQ_DR', 'SPQR'])
export type EncryptionMode = z.infer<typeof EncryptionModeEnum>

export const MinimalUserSchema = z
  .object({
    id: UserIdSchema,
    username: z.string().optional(),
    name: z.string().optional(),
    avatarUrl: z.string().nullable().optional(),
    encryptedProfile: Base64StringSchema.nullable().optional(),
    profileVersion: z.number().int().nonnegative().optional(),
    role: z.string().optional(),
    isVerified: z.boolean().optional()
  })
  .passthrough()

export const MinimalConversationSchema = z
  .object({
    id: ConversationIdSchema,
    isGroup: z.boolean().default(false),
    encryptedMetadata: PayloadStringSchema.nullable().optional(),
    creatorId: UserIdSchema.nullable().optional(),
    updatedAt: z.preprocess((val) => {
      if (val == null) return undefined
      try {
        const d = new Date(val as string | number | Date)
        return isNaN(d.getTime()) ? undefined : d.toISOString()
      } catch {
        return undefined
      }
    }, z.string().optional()),
    unreadCount: z.number().default(0),
    keyRotationPending: z.boolean().optional(),
    requiresKeyRotation: z.boolean().optional(),
    encryptionMode: EncryptionModeEnum.default('SENDER_KEY'),
    activePqDeviceId: z.string().nullable().optional()
  })
  .passthrough()

export const ParticipantSchema = z.object({
  id: UserIdSchema,
  userId: UserIdSchema.optional(),
  user: z
    .object({
      id: UserIdSchema,
      pqPublicKey: z.string().optional(),
      signingKeyV2: z.string().nullable().optional()
    })
    .passthrough()
    .optional(),
  encryptedProfile: Base64StringSchema.nullable().optional(),
  profileVersion: z.number().int().nonnegative().optional(),
  pqPublicKey: z.string().optional(),
  signingKeyV2: z.string().nullable().optional(),
  devices: z
    .array(
      z.object({
        id: z.string(),
        pqPublicKey: z.string().nullable().optional(),
        signingKeyV2: z.string().nullable().optional()
      })
    )
    .optional(),
  role: z.enum(['ADMIN', 'MEMBER', 'admin', 'member']),
  isPinned: z.boolean().optional()
})

export const ConversationSchema = MinimalConversationSchema.extend({
  participants: z.array(ParticipantSchema),
  lastMessage: z.lazy(() => IncomingMessageSchema).nullable(),
  lastUpdated: z.number().optional()
}).passthrough()

export const ConversationUiSchema = ConversationSchema.extend({
  decryptedMetadata: z
    .object({
      title: z.string().optional(),
      description: z.string().optional(),
      avatarUrl: z.string().optional(),
      avatarKey: z.string().optional(),
      avatarType: z.string().optional()
    })
    .optional()
}).passthrough()

/** Maximum store-and-forward message age; same as the default. */
export const MAX_MESSAGE_TTL_SECONDS = 14 * 24 * 60 * 60

/** User id shape allowed in a target list (uuid/nanoid). */
const userIdShape = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)

export const MessageSendPayloadSchema = z.object({
  conversationId: z.string().min(1),
  content: z.string().min(1),
  sessionId: z.string().optional(),
  tempId: z.number().int().optional(),
  // Reject an expiresAt beyond 14 days, and any unparseable value.
  expiresAt: z
    .string()
    .datetime()
    .refine(
      (value) => {
        const ms = Date.parse(value)
        return Number.isFinite(ms) && ms <= Date.now() + MAX_MESSAGE_TTL_SECONDS * 1000
      },
      { message: `expiresAt exceeds maximum TTL (${MAX_MESSAGE_TTL_SECONDS}s)` }
    )
    .optional(),
  pushPayloads: z.record(z.string(), z.string()).optional(),
  repliedToId: z.string().optional(),
  isViewOnce: z.boolean().optional(),
  silent: z.boolean().optional(),
  targetRecipients: z.array(userIdShape).max(500).optional(), // hard limit
  deleteSecret: z.string().optional(),
  // Opaque per-group sender id. A group sender supplies it instead of letting
  // the server bind the authenticated userId; the server stores it verbatim.
  senderPseudonym: z
    .string()
    .regex(/^[A-Za-z0-9_-]{22}$/)
    .optional(),
  // userId -> delivery token, piggybacked on invite messages so the server can
  // register routing rows for offline discovery without learning the roster.
  // Zod 4: the first z.record argument is the KEY schema.
  targetDeliveryTokens: z.record(userIdShape, z.string().regex(/^[A-Za-z0-9_-]{43}$/)).optional()
})

export const IncomingMessageSchema = z
  .object({
    id: MessageIdSchema,
    conversationId: ConversationIdSchema,
    senderId: UserIdSchema,
    content: PayloadStringSchema.optional().nullable(),
    timestamp: z.preprocess((val) => {
      if (val == null) return undefined
      try {
        const d = new Date(val as string | number | Date)
        return isNaN(d.getTime()) ? undefined : d.toISOString()
      } catch {
        return undefined
      }
    }, z.string().optional()),
    createdAt: z.preprocess(
      (val) => {
        if (val === null || val === undefined) return undefined

        // Guard toISOString() against an invalid Date (Invalid Date / NaN).
        if (val instanceof Date) {
          return Number.isNaN(val.getTime()) ? String(val) : val.toISOString()
        }

        if (typeof val === 'number') {
          const d = new Date(val)
          return Number.isNaN(d.getTime()) ? String(val) : d.toISOString()
        }

        if (typeof val === 'string') return val
        return String(val) // string, so refine can still report it
      },
      z
        .string()
        .default(() => new Date().toISOString())
        .refine((val) => !isNaN(Date.parse(val)), {
          message: 'Invalid date format'
        })
    )
  })
  .passthrough()

export const WebRTCSignalTypeSchema = z.enum([
  'request',
  'accept',
  'offer',
  'answer',
  'ice-candidate',
  'end',
  'reject',
  'media-state',
  'peer-joined',
  'key-request'
])

// Call relay address: an opaque 24-byte token (base64url, 32 chars) issued per
// session. It replaces userId in `from`/`to`, so relay packets, logs and pub/sub
// never carry a long-lived identifier. Strict on purpose: a legacy userId is
// rejected, never accepted as a token.
export const CALL_RELAY_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32}$/
export const CallRelayTokenSchema = z
  .string()
  .regex(CALL_RELAY_TOKEN_PATTERN, 'invalid_call_relay_token')

export const WebRTCSignalingSchema = z
  .object({
    type: WebRTCSignalTypeSchema,
    from: CallRelayTokenSchema,
    // passthrough: the payload is usually an encrypted string, but may be an
    // object when the transport layer does not encrypt it.
    payload: z.unknown().optional()
  })
  .passthrough()

const RawServerMessageBaseSchema = z.object({
  id: z.string(),
  tempId: z.union([z.string(), z.number()]).optional(),
  type: z.enum(['USER', 'SYSTEM']).optional(),
  conversationId: z.string(),
  senderId: z.string(),
  sender: z
    .object({
      id: z.string(),
      encryptedProfile: Base64StringSchema.nullable().optional(),
      name: z.string().optional(),
      username: z.string().optional(),
      avatarUrl: z.string().nullable().optional()
    })
    .optional(),
  content: PayloadStringSchema.optional().nullable(),
  fileUrl: z.string().nullable().optional(),
  fileKey: Base64StringSchema.nullable().optional(),
  fileKeyToken: z.string().max(1024).nullable().optional(),
  fileName: z.string().nullable().optional(),
  fileType: z.string().optional(),
  fileSize: z.number().optional(),
  isBlindAttachment: z.boolean().optional(),
  sessionId: z.string().nullable().optional(),
  encryptedSessionKey: PayloadStringSchema.optional().nullable(),
  // Per-conversation sequence; order no longer depends on wall-clock time.
  // Optional so legacy rows and clients stay valid.
  seq: z.number().optional(),
  createdAt: z.string(),
  repliedToId: z.string().optional(),
  linkPreview: z.unknown().optional(),
  expiresAt: z.string().nullable().optional(),
  isViewOnce: z.boolean().optional()
})

export type RawServerMessage = z.infer<typeof RawServerMessageBaseSchema> & {
  repliedTo?: RawServerMessage // recursion, TypeScript side only
}

// The schema needs z.lazy for the recursive field; the type stays explicit to
// avoid `any`.
export const RawServerMessageSchema: z.ZodType<RawServerMessage> =
  RawServerMessageBaseSchema.extend({
    repliedTo: z.lazy(() => RawServerMessageSchema.optional())
  })

export const ShadowVaultMessageSchema = z
  .object({
    id: MessageIdSchema,
    conversationId: ConversationIdSchema,
    senderId: UserIdSchema,
    content: PayloadStringSchema.optional().nullable(),
    createdAt: z.preprocess(
      (val) => {
        if (val === null || val === undefined) return undefined

        // Guard toISOString() against an invalid Date (Invalid Date / NaN).
        if (val instanceof Date) {
          return Number.isNaN(val.getTime()) ? String(val) : val.toISOString()
        }

        if (typeof val === 'number') {
          const d = new Date(val)
          return Number.isNaN(d.getTime()) ? String(val) : d.toISOString()
        }

        if (typeof val === 'string') return val
        return String(val) // string, so refine can still report it
      },
      z
        .string()
        .default(() => new Date().toISOString())
        .refine((val) => !isNaN(Date.parse(val)), {
          message: 'Invalid date format'
        })
    ),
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
    expireTimer: z.number().optional(),
    isTimerNotice: z.boolean().optional(),
    isGroupNotice: z.boolean().optional(),
    // Exact send time from the ciphertext, kept locally so the display stays
    // precise after a reload (the server only has a coarse createdAt).
    sentAt: z.number().optional()
  })
  .passthrough()

export const DistributeKeysPayloadSchema = z.object({
  conversationId: z.string().min(1),
  keys: z.array(
    z.object({
      userId: z.string(),
      targetDeviceId: z.string().optional(),
      targetDeviceKey: z.string().optional(),
      key: z.string(),
      senderDeviceKey: z.string().optional(),
      drHeader: z.any().optional()
    })
  )
})

export const KeyRequestPayloadSchema = z.object({
  conversationId: z.string().min(1),
  sessionId: z.string().min(1),
  targetId: z.string().optional(),
  requesterId: z.string().optional(),
  requesterPqPublicKey: z.string().optional(),
  requesterDeviceId: z.string().optional()
})

export const GroupKeyRequestPayloadSchema = z.object({
  conversationId: z.string().min(1),
  targetSenderId: z.string().optional(),
  targetDeviceKey: z.string().optional(),
  requesterId: z.string().optional(),
  requesterDeviceId: z.string().optional()
})

export const KeyFulfillmentPayloadSchema = z.object({
  requesterId: z.string().min(1),
  conversationId: z.string().min(1),
  sessionId: z.string().optional(),
  encryptedKey: z.string().min(1),
  targetDeviceId: z.string().optional(),
  senderDeviceKey: z.string().optional(),
  drHeader: z.any().optional()
})

export const PushVerifyPayloadSchema = z.object({
  endpoint: z.string().min(1).max(2048),
  // 32 random bytes as hex; anything else never matches a stored challenge.
  challenge: z.string().regex(/^[0-9a-f]{64}$/)
})

export const PushSubscribePayloadSchema = z.object({
  // The server checks the endpoint against a provider allowlist. The length cap
  // here stops a large socket body from being sealed and stored.
  endpoint: z.string().min(1).max(2048),
  keys: z.object({
    p256dh: z.string().min(1).max(256),
    auth: z.string().min(1).max(64)
  })
})
