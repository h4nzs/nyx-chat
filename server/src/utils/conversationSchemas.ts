// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { z } from 'zod'
import { isValidGroupMetadataEnvelope } from './groupMetadataBlob.js'

const DELIVERY_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/

export const userIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'Invalid user id')

export const MAX_CONVERSATION_PARTICIPANTS = 500

export const MAX_INVITE_PARTICIPANTS = 50

export const MAX_GROUP_METADATA_CHARS = 512 * 1024

// z.object() strips unknown keys and zodValidate replaces req.body, so every field a handler reads must be listed here.
export const conversationSchema = z.object({
  id: z.string().optional(),
  isGroup: z.boolean().optional(),
  encryptedMetadata: z.string().nullable().optional()
})

// A delivery token is discovery: possession proves membership, not the invited userId.
export const deliveryTokenSchema = z.string().regex(DELIVERY_TOKEN_RE)

// Every invited member must have a delivery token, or the client sees a group it cannot decrypt.
export function missingDeliveryTokens(
  userIds: readonly string[],
  tokens: Record<string, string> | undefined
): string[] {
  const unique = Array.from(new Set(userIds))
  return unique.filter((userId) => typeof tokens?.[userId] !== 'string')
}

// Entry count is capped here; device ownership is checked in the handler because it needs a Device query.
export const initialSessionSchema = z.object({
  sessionId: z.string().min(1).max(128),
  initialKeysPerDevice: z
    .record(z.string().min(1).max(128), z.string().min(1).max(8192))
    .refine((keys) => Object.keys(keys).length <= 500, {
      message: 'too many initial keys (max 500)'
    }),
  initiatorCiphertextsPerDevice: z.record(z.string().min(1).max(128), z.string().min(1).max(8192))
})

export const createConversationBodySchema = conversationSchema.pick({ isGroup: true }).extend({
  encryptedMetadata: z
    .union([
      z.null(),
      z
        .string()
        .min(1)
        .max(MAX_GROUP_METADATA_CHARS)
        .refine(isValidGroupMetadataEnvelope, { message: 'Invalid group metadata' })
    ])
    .optional(),
  userIds: z.array(userIdSchema).min(1).max(MAX_CONVERSATION_PARTICIPANTS),
  initialSession: initialSessionSchema.optional(),
  // Zod 4: the first z.record argument is the KEY schema.
  deliveryTokens: z
    .record(userIdSchema, deliveryTokenSchema)
    .refine((map) => Object.keys(map).length <= MAX_CONVERSATION_PARTICIPANTS, {
      message: `too many delivery tokens (max ${MAX_CONVERSATION_PARTICIPANTS})`
    })
    .optional(),
  // Direct 1:1 mailbox tokens come from the initial session seed, not conversationId+userId.
  mailboxTokens: z
    .record(userIdSchema, deliveryTokenSchema)
    .refine((map) => Object.keys(map).length <= MAX_CONVERSATION_PARTICIPANTS, {
      message: `too many mailbox tokens (max ${MAX_CONVERSATION_PARTICIPANTS})`
    })
    .optional(),
  // Only shape z.string() here: the 64-hex check stays in the handler for a specific error message.
  adminSecretHash: z.string().optional()
})

export const addParticipantsBodySchema = z.object({
  userIds: z.array(userIdSchema).min(1).max(MAX_INVITE_PARTICIPANTS),
  deliveryTokens: z
    .record(userIdSchema, deliveryTokenSchema)
    .refine((map) => Object.keys(map).length <= MAX_INVITE_PARTICIPANTS, {
      message: `too many delivery tokens (max ${MAX_INVITE_PARTICIPANTS})`
    })
    .optional(),
  targetRecipients: z.array(userIdSchema).max(MAX_CONVERSATION_PARTICIPANTS).optional()
})

export const updateConversationDetailsBodySchema = z.object({
  encryptedMetadata: z
    .string()
    .min(1)
    .max(MAX_GROUP_METADATA_CHARS)
    .refine(isValidGroupMetadataEnvelope, { message: 'Invalid group metadata' }),
  targetRecipients: z.array(userIdSchema).max(MAX_CONVERSATION_PARTICIPANTS).optional()
})

export const removeParticipantBodySchema = z
  .object({
    targetRecipients: z.array(userIdSchema).max(MAX_CONVERSATION_PARTICIPANTS).optional()
  })
  .optional()
