// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { RedisClientType } from 'redis'
import type { PrismaClient } from '@prisma/client'
import { TransportOpCode, PushSubscribePayloadSchema, PushVerifyPayloadSchema } from '@nyx/shared'
import type { KeyRequestPayload, KeyFulfillmentPayload, GroupKeyRequestPayload } from '@nyx/shared'
import crypto from 'crypto'

import { encodeMessageContent } from '../utils/messageContent.js'
import { reserveMessageSeq, type SeqPrismaClient } from '../utils/messageSequence.js'
import { messageTimeBucket } from '../utils/temporalBucket.js'
import { sendPushVerificationChallenge } from '../utils/sendPushNotification.js'
import {
  consumePushChallenge,
  createPushChallenge,
  type PushChallengeStore
} from '../utils/pushChallenge.js'
import { isAllowedPushEndpoint, PUSH_MAX_SUBSCRIPTIONS_PER_DEVICE } from '../utils/pushEndpoint.js'
import { sanitizeForLog } from '../utils/logger.js'
import { getSodium } from '../lib/sodium.js'
import { credentialTokenMatches, sealAtRest } from '../utils/atRestSecrets.js'
import { identityTag, openIdentityMembers, sealIdentity } from '../utils/redisIdentity.js'
import { tagCandidates } from '../utils/routingIdentity.js'
import { authorizeGroupSystemWrite, type GroupRealtimeAuthDb } from '../utils/groupRealtimeAuth.js'
import {
  filterConversationParticipants,
  hasConversationMembership,
  isConversationParticipant,
  type ConversationParticipantDb
} from '../utils/conversationParticipants.js'
import { deleteR2File } from '../utils/r2.js'
import {
  openSenderId,
  sealSystemContentDeviceKeys,
  senderIdForStorage
} from '../utils/senderIdentity.js'
import { sanitizeGroupMetadataBlob } from '../utils/groupMetadataBlob.js'
import { relayCallSignal } from '../utils/callRelayTokens.js'
import { incCounter, SECURITY_BLOCKS } from '../utils/metrics.js'
import {
  burnerHostKey,
  BURNER_TERMINATED_TTL_SECONDS,
  decodeBurnerHost
} from '../utils/burnerRooms.js'
import { BURNER_EVENT_RATE_LIMIT } from '../utils/guestPolicy.js'
import { joinRoom, type RoomRedisClient } from '../utils/roomMembership.js'

export interface RealtimeContext {
  sendToUser: (
    targetUserId: string,
    opCode: TransportOpCode,
    base64Payload: string,
    isDatagram?: boolean,
    deviceId?: string
  ) => Promise<void>
  sendToDevice: (
    targetUserId: string,
    targetDeviceId: string,
    opCode: TransportOpCode,
    base64Payload: string,
    isDatagram?: boolean
  ) => Promise<void>
  broadcastToUsers: (userIds: string[], opCode: TransportOpCode, data: unknown) => Promise<void>
  sendJsonToUser: (
    targetUserId: string,
    opCode: TransportOpCode,
    data: unknown,
    isDatagram?: boolean,
    deviceId?: string
  ) => Promise<void>
  checkRateLimit: (
    userId: string,
    event: string,
    limit: number,
    windowSeconds: number
  ) => Promise<boolean>
  isActiveDeviceAllowed: (userId: string, deviceId: string) => Promise<boolean>
  prisma: PrismaClient
  redisClient: RedisClientType
  pubClient: RedisClientType
}

async function sendAck(
  ctx: RealtimeContext,
  userId: string,
  deviceId: string,
  msgId: string,
  data: Record<string, unknown>
): Promise<void> {
  await ctx.sendJsonToUser(userId, TransportOpCode.ACK, { msgId, data }, false, deviceId)
}

async function emitEventToUser(
  ctx: RealtimeContext,
  userId: string,
  event: string,
  data: unknown,
  deviceId?: string
): Promise<void> {
  await ctx.sendJsonToUser(userId, TransportOpCode.KEY_SYNC, { event, data }, false, deviceId)
}

// Metrics label only: a bounded opcode value, never an identity.
function opcodeLabel(opCode: number): string {
  return `0x${opCode.toString(16)}`
}

export async function handleKeySync(
  ctx: RealtimeContext,
  userId: string,
  deviceId: string,
  payload: { event: string; msgId: string; data: unknown },
  _msgIdFromRust?: string
): Promise<void> {
  const { event, msgId, data } = payload

  try {
    switch (event) {
      case 'session:request_key': {
        const { conversationId, sessionId, targetId } = data as KeyRequestPayload
        if (!conversationId) return
        if (!(await ctx.checkRateLimit(userId, 'session_request_key', 20, 60))) return

        if (targetId) {
          const participantDb = ctx.prisma as unknown as ConversationParticipantDb
          const [requesterIsParticipant, targetIsParticipant] = await Promise.all([
            isConversationParticipant(participantDb, conversationId, userId).catch(() => false),
            isConversationParticipant(participantDb, conversationId, targetId).catch(() => false)
          ])
          if (!requesterIsParticipant || !targetIsParticipant) {
            console.warn(
              '[Security] session:request_key denied — requester/target is not a participant:',
              sanitizeForLog(userId)
            )
            await emitEventToUser(ctx, userId, 'session:request_key_failed', {
              sessionId,
              targetId: 'UNAUTHORIZED',
              reason: 'Not a conversation participant'
            })
            break
          }

          const me = await ctx.prisma.user.findUnique({
            where: { id: userId },
            include: { devices: { where: { id: deviceId } } }
          })
          const meDevice = me?.devices[0]

          await emitEventToUser(ctx, targetId, 'session:request_key', {
            conversationId,
            requesterId: userId,
            sessionId,
            requesterPqPublicKey: meDevice?.pqPublicKey
              ? Buffer.from(meDevice.pqPublicKey).toString('base64url')
              : undefined,
            requesterDeviceId: deviceId
          })
        } else if (sessionId) {
          await emitEventToUser(ctx, userId, 'session:request_key_failed', {
            sessionId,
            targetId: 'UNKNOWN',
            reason: 'Opaque Mailbox requires targetId'
          })
        }
        break
      }

      case 'session:fulfill_response': {
        const { requesterId, conversationId, sessionId, encryptedKey, targetDeviceId } =
          data as KeyFulfillmentPayload
        if (!requesterId || !conversationId || !encryptedKey) return
        if (!(await ctx.checkRateLimit(userId, 'session_fulfill_response', 60, 60))) return

        const fulfillerIsParticipant = await isConversationParticipant(
          ctx.prisma as unknown as ConversationParticipantDb,
          conversationId,
          userId
        ).catch(() => false)
        if (!fulfillerIsParticipant) {
          console.warn(
            '[Security] session:fulfill_response denied — fulfiller is not a conversation participant:',
            sanitizeForLog(userId)
          )
          return
        }

        if (requesterId !== userId) {
          const requesterIsParticipant = await isConversationParticipant(
            ctx.prisma as unknown as ConversationParticipantDb,
            conversationId,
            requesterId
          ).catch(() => false)
          if (!requesterIsParticipant) {
            console.warn(
              '[Security] session:fulfill_response denied — requester is not a conversation participant:',
              sanitizeForLog(userId)
            )
            return
          }
        }

        const emitPayload = {
          conversationId,
          sessionId,
          encryptedKey,
          type: 'SESSION_KEY',
          senderId: userId
        }
        await emitEventToUser(ctx, requesterId, 'session:new_key', emitPayload, targetDeviceId)
        break
      }

      case 'messages:distribute_keys': {
        if (msgId)
          await sendAck(ctx, userId, deviceId, msgId, {
            ok: false,
            error: 'distribute_keys removed — use pairwise GROUP_KEY delivery'
          })
        break
      }
      case 'group:request_key': {
        const { conversationId, targetSenderId, targetDeviceKey } = data as GroupKeyRequestPayload
        if (!conversationId) return
        if (!(await ctx.checkRateLimit(userId, 'group_request_key', 60, 60))) return

        let fulfillerId = targetSenderId
        if (targetDeviceKey) {
          try {
            const dev = await ctx.prisma.device.findFirst({
              where: { pqPublicKey: Buffer.from(targetDeviceKey, 'base64url') },
              select: { userId: true }
            })
            if (dev?.userId) fulfillerId = dev.userId
          } catch {}
        }
        if (!fulfillerId) {
          return
        }

        const participantDb = ctx.prisma as unknown as ConversationParticipantDb
        // A requester with an invite-created row may ask for the first key before it
        // enrolls its token; a fulfiller must already be a verified participant.
        const requesterIsParticipant =
          (await hasConversationMembership(participantDb, conversationId, userId)) ||
          (await isConversationParticipant(participantDb, conversationId, userId).catch(
            () => false
          ))
        const fulfillerIsParticipant = await isConversationParticipant(
          participantDb,
          conversationId,
          fulfillerId
        ).catch(() => false)
        if (!requesterIsParticipant || !fulfillerIsParticipant) {
          console.warn(
            '[Security] group:request_key denied — requester/target is not a participant:',
            sanitizeForLog(userId)
          )
          await emitEventToUser(ctx, userId, 'group:key_request_failed', {
            conversationId,
            reason: 'Not a conversation participant'
          })
          return
        }

        if (fulfillerId) {
          const me = await ctx.prisma.user.findUnique({
            where: { id: userId },
            include: { devices: { where: { id: deviceId } } }
          })
          const meDevice = me?.devices[0]

          if (meDevice?.pqPublicKey) {
            await emitEventToUser(ctx, fulfillerId, 'group:fulfill_key_request', {
              conversationId,
              requesterId: userId,
              requesterPqPublicKey: Buffer.from(meDevice.pqPublicKey).toString('base64url'),
              requesterDeviceId: deviceId,
              targetDeviceKey
            })
          } else {
            await emitEventToUser(ctx, userId, 'group:key_request_failed', {
              conversationId,
              reason: 'Missing PQ public key'
            })
          }
        }
        break
      }

      case 'group:fulfilled_key': {
        const {
          requesterId,
          conversationId,
          encryptedKey,
          targetDeviceId,
          senderDeviceKey,
          senderSigningKeyV2,
          drHeader,
          senderPseudonym,
          adminToken,
          adminCapabilityToken
        } = data as KeyFulfillmentPayload & {
          senderPseudonym?: string
          senderSigningKeyV2?: string
          adminToken?: boolean
          adminCapabilityToken?: string
        }
        if (!requesterId || !conversationId || !encryptedKey) return
        if (!(await ctx.checkRateLimit(userId, 'group_fulfilled_key', 60, 60))) return

        const groupWriteAuth = await authorizeGroupSystemWrite(
          ctx.prisma as unknown as GroupRealtimeAuthDb,
          { userId, conversationId, adminCapabilityToken, requireAdmin: adminToken === true }
        ).catch(() => ({ ok: false as const, reason: 'unauthorized' as const }))
        if (!groupWriteAuth.ok) {
          console.warn(
            '[Security] group:fulfilled_key denied (',
            groupWriteAuth.reason,
            ') by',
            sanitizeForLog(userId)
          )
          return
        }

        // Even an admin may only address a requester the server can route to (verified
        // member, receipt/session proof, or invite-created delivery row for onboarding).
        if (requesterId !== userId) {
          const requesterDb = ctx.prisma as unknown as ConversationParticipantDb
          const requesterIsParticipant =
            (await hasConversationMembership(requesterDb, conversationId, requesterId)) ||
            (await isConversationParticipant(requesterDb, conversationId, requesterId).catch(
              () => false
            ))
          if (!requesterIsParticipant) {
            console.warn(
              '[Security] group:fulfilled_key denied (requester not in conversation) by',
              sanitizeForLog(userId)
            )
            return
          }
        }

        const emitPayload: Record<string, unknown> = {
          conversationId,
          encryptedKey,
          type: 'GROUP_KEY',
          senderId: senderPseudonym ?? userId,
          senderDeviceKey
        }
        if (typeof senderSigningKeyV2 === 'string' && senderSigningKeyV2)
          emitPayload.senderSigningKeyV2 = senderSigningKeyV2
        if (drHeader) emitPayload.drHeader = drHeader
        if (adminToken) emitPayload.adminToken = true

        const groupKeyAt = messageTimeBucket()
        await ctx.prisma
          .$transaction(async (tx) => {
            const seq = await reserveMessageSeq(tx as unknown as SeqPrismaClient, conversationId)
            await tx.message.create({
              data: {
                conversationId,
                senderId: await senderIdForStorage({ isGroup: true, userId, senderPseudonym }),
                type: 'SYSTEM',
                seq,
                createdAt: groupKeyAt,
                content: encodeMessageContent(
                  await sealSystemContentDeviceKeys(
                    JSON.stringify({
                      type: 'GROUP_KEY',
                      key: encryptedKey,
                      senderDeviceKey,
                      ...(typeof senderSigningKeyV2 === 'string' && senderSigningKeyV2
                        ? { senderSigningKeyV2 }
                        : {}),
                      targetDeviceKey: targetDeviceId,
                      ...(typeof (data as { targetDeviceKey?: unknown }).targetDeviceKey ===
                        'string' && (data as { targetDeviceKey?: string }).targetDeviceKey
                        ? {
                            targetIdentityKey: (data as { targetDeviceKey?: string })
                              .targetDeviceKey
                          }
                        : {}),
                      ...(adminToken ? { adminToken: true } : {})
                    })
                  ),
                  'SYSTEM'
                ),
                expiresAt: new Date(groupKeyAt.getTime() + 7 * 24 * 60 * 60 * 1000)
              }
            })
          })
          .catch((e: unknown) => console.warn('[KeySync] Failed to persist group key envelope:', e))

        await emitEventToUser(ctx, requesterId, 'session:new_key', emitPayload, targetDeviceId)
        break
      }

      case 'metadata:updated': {
        const {
          conversationId,
          encryptedMetadata,
          targetRecipients,
          senderPseudonym,
          adminCapabilityToken
        } = data as {
          conversationId: string
          encryptedMetadata: string
          targetRecipients: string[]
          senderPseudonym?: string
          adminCapabilityToken?: string
        }
        if (!conversationId || !encryptedMetadata || !Array.isArray(targetRecipients)) return
        if (!(await ctx.checkRateLimit(userId, 'metadata_updated', 60, 60))) return

        const metadataAuth = await authorizeGroupSystemWrite(
          ctx.prisma as unknown as GroupRealtimeAuthDb,
          { userId, conversationId, adminCapabilityToken, targetRecipients }
        ).catch(() => ({ ok: false as const, reason: 'unauthorized' as const }))
        if (!metadataAuth.ok) {
          console.warn(
            '[Security] metadata:updated denied (',
            metadataAuth.reason,
            ') by',
            sanitizeForLog(userId)
          )
          return
        }
        const allowedTargets = metadataAuth.allowedTargets

        const safeMetadata = sanitizeGroupMetadataBlob(encryptedMetadata)

        const metaAt = messageTimeBucket()
        await ctx.prisma.$transaction(async (tx) => {
          const seq = await reserveMessageSeq(tx as unknown as SeqPrismaClient, conversationId)
          await tx.message.create({
            data: {
              id: `sys_meta_${crypto.randomUUID()}`,
              conversationId,
              senderId: await senderIdForStorage({ isGroup: true, userId, senderPseudonym }),
              type: 'SYSTEM',
              seq,
              createdAt: metaAt,
              content: encodeMessageContent(
                JSON.stringify({ type: 'METADATA_UPDATED', encryptedMetadata: safeMetadata }),
                'SYSTEM'
              ),
              isViewOnce: false,
              expiresAt: new Date(metaAt.getTime() + 7 * 24 * 60 * 60 * 1000)
            }
          })
        })

        // One multicast frame for the whole roster, not one publish each.
        if (allowedTargets.length > 0) {
          await ctx.broadcastToUsers(allowedTargets, TransportOpCode.KEY_SYNC, {
            event: 'conversation:updated',
            data: { id: conversationId, encryptedMetadata: safeMetadata }
          })
        }
        break
      }

      case 'auth:request_linking_qr': {
        if (!(await ctx.checkRateLimit(userId, 'linking_qr', 5, 60))) return
        const sodium = await getSodium()
        const linkingToken = sodium.to_hex(sodium.randombytes_buf(32))

        await ctx.redisClient.setEx(
          `linking_token:${linkingToken}`,
          300,
          await sealAtRest(JSON.stringify({ userId, deviceId }))
        )

        await emitEventToUser(ctx, userId, 'auth:linking_qr_ready', { linkingToken }, deviceId)
        break
      }

      case 'message:unsend': {
        const { messageId, conversationId, targetRecipients, deleteSecret, r2Key } = data as {
          messageId: string
          conversationId: string
          targetRecipients?: string[]
          deleteSecret?: string
          r2Key?: string
        }
        if (!messageId || !conversationId) return
        const msg = await ctx.prisma.message.findUnique({
          where: { id: messageId },
          select: { conversationId: true, senderId: true, deleteSecret: true }
        })
        if (!msg) return
        if (msg.conversationId !== conversationId) return

        const openedSenderId = await openSenderId(msg.senderId)
        const isSender = openedSenderId !== null && openedSenderId === userId
        const hasValidSecret =
          typeof deleteSecret === 'string' &&
          !!msg.deleteSecret &&
          credentialTokenMatches(msg.deleteSecret, deleteSecret)
        if (!isSender && !hasValidSecret) {
          console.warn(
            '[Security] Unauthorized unsend attempt by',
            sanitizeForLog(userId),
            'for message',
            sanitizeForLog(messageId)
          )
          return
        }
        const deletedBy = openedSenderId ?? undefined

        if (typeof r2Key === 'string' && r2Key.length > 0) {
          const owned = await ctx.prisma.uploadedObject
            .findFirst({
              where: { objectKey: r2Key, ownerTag: { in: await tagCandidates(userId) } },
              select: { id: true }
            })
            .catch(() => null)
          if (owned) {
            try {
              await deleteR2File(r2Key)
              await ctx.prisma.uploadedObject
                .deleteMany({ where: { objectKey: r2Key } })
                .catch(() => {})
            } catch (e) {
              console.warn('[R2] unsend delete failed:', sanitizeForLog(String(e)))
            }
          }
        }

        // deleteMany: idempotent — REST may already have deleted the row.
        await ctx.prisma.message.deleteMany({ where: { id: messageId } })

        const requested =
          Array.isArray(targetRecipients) && targetRecipients.length > 0
            ? targetRecipients
            : openedSenderId
              ? [openedSenderId]
              : []
        const participants = new Set(
          await filterConversationParticipants(
            ctx.prisma as unknown as ConversationParticipantDb,
            conversationId,
            requested
          ).catch(() => [] as string[])
        )
        const notified = Array.from(
          new Set(
            requested.filter(
              (targetId): targetId is string =>
                typeof targetId === 'string' && targetId !== userId && participants.has(targetId)
            )
          )
        )
        if (notified.length > 0) {
          await ctx.broadcastToUsers(notified, TransportOpCode.KEY_SYNC, {
            event: 'message:deleted_remotely',
            data: { messageId, conversationId, deletedBy }
          })
        }
        break
      }

      case 'push:subscribe': {
        const parsedSubscription = PushSubscribePayloadSchema.safeParse(data)
        if (!parsedSubscription.success) return
        const { endpoint, keys } = parsedSubscription.data
        if (!isAllowedPushEndpoint(endpoint)) return
        if (!(await ctx.checkRateLimit(userId, 'push_subscribe', 5, 60))) return

        const endpointSealed = await sealAtRest(endpoint)
        const existingSubscription = await ctx.prisma.pushSubscription.findFirst({
          where: { endpointSealed },
          select: {
            id: true,
            deviceId: true,
            p256dh: true,
            auth: true,
            verifiedAt: true,
            device: { select: { userId: true } }
          }
        })
        if (existingSubscription) {
          if (existingSubscription.device?.userId !== userId) return
          const verifiedAt =
            existingSubscription.deviceId === deviceId &&
            existingSubscription.p256dh === keys.p256dh &&
            existingSubscription.auth === keys.auth
              ? existingSubscription.verifiedAt
              : null
          await ctx.prisma.pushSubscription.update({
            where: { id: existingSubscription.id },
            data: { p256dh: keys.p256dh, auth: keys.auth, deviceId, verifiedAt }
          })
          if (verifiedAt) break
        } else {
          const count = await ctx.prisma.pushSubscription.count({ where: { deviceId } })
          if (count >= PUSH_MAX_SUBSCRIPTIONS_PER_DEVICE) {
            const oldest = await ctx.prisma.pushSubscription.findFirst({
              where: { deviceId },
              orderBy: { createdAt: 'asc' },
              select: { id: true }
            })
            if (oldest) {
              await ctx.prisma.pushSubscription.delete({ where: { id: oldest.id } }).catch(() => {})
            }
          }
          await ctx.prisma.pushSubscription.create({
            data: { endpointSealed, p256dh: keys.p256dh, auth: keys.auth, deviceId }
          })
        }

        const challenge = await createPushChallenge(
          ctx.redisClient as unknown as PushChallengeStore,
          { deviceId, endpointSealed }
        )
        if (challenge) {
          await sendPushVerificationChallenge(
            { endpointSealed, p256dh: keys.p256dh, auth: keys.auth },
            challenge
          )
        }
        break
      }

      case 'push:verify': {
        const parsedVerify = PushVerifyPayloadSchema.safeParse(data)
        if (!parsedVerify.success) return
        const { endpoint, challenge } = parsedVerify.data
        if (!isAllowedPushEndpoint(endpoint)) return
        if (!(await ctx.checkRateLimit(userId, 'push_verify', 10, 60))) return

        const endpointSealed = await sealAtRest(endpoint)
        const subscription = await ctx.prisma.pushSubscription.findFirst({
          where: { endpointSealed, deviceId },
          select: { id: true }
        })
        if (!subscription) return

        const verified = await consumePushChallenge(
          ctx.redisClient as unknown as PushChallengeStore,
          { deviceId, endpointSealed, challenge }
        )
        if (!verified) return

        await ctx.prisma.pushSubscription.update({
          where: { id: subscription.id },
          data: { verifiedAt: new Date() }
        })
        break
      }

      case 'push:unsubscribe': {
        await ctx.prisma.pushSubscription.deleteMany({ where: { deviceId } })
        break
      }

      case 'burner:join': {
        if (
          !(await ctx.checkRateLimit(
            userId,
            'burner_join',
            BURNER_EVENT_RATE_LIMIT.limit,
            BURNER_EVENT_RATE_LIMIT.windowSeconds
          ))
        ) {
          if (msgId)
            await sendAck(ctx, userId, deviceId, msgId, { ok: false, error: 'RATE_LIMITED' })
          return
        }
        const { roomId } = data as { roomId?: string }
        if (!roomId) return
        const terminated = (await ctx.redisClient.exists(`burner:terminated:${roomId}`)) === 1
        if (!terminated) {
          await joinRoom(ctx.pubClient as unknown as RoomRedisClient, {
            kind: 'burner',
            roomId,
            sealedMember: await sealIdentity(userId),
            memberTag: identityTag(userId)
          })
        }
        if (msgId) await sendAck(ctx, userId, deviceId, msgId, { ok: true, terminated })
        break
      }
      case 'burner:send': {
        if (
          !(await ctx.checkRateLimit(
            userId,
            'burner_message',
            BURNER_EVENT_RATE_LIMIT.limit,
            BURNER_EVENT_RATE_LIMIT.windowSeconds
          ))
        ) {
          if (msgId)
            await sendAck(ctx, userId, deviceId, msgId, { ok: false, error: 'RATE_LIMITED' })
          return
        }
        const { roomId, ciphertext } = data as { roomId: string; ciphertext: string }
        if (await ctx.redisClient.exists(`burner:terminated:${roomId}`)) {
          if (msgId)
            await sendAck(ctx, userId, deviceId, msgId, { ok: false, error: 'ROOM_TERMINATED' })
          return
        }

        const host = await decodeBurnerHost(await ctx.redisClient.get(burnerHostKey(roomId)))
        if (!host) {
          if (msgId)
            await sendAck(ctx, userId, deviceId, msgId, { ok: false, error: 'ROOM_UNKNOWN' })
          return
        }

        await joinRoom(ctx.pubClient as unknown as RoomRedisClient, {
          kind: 'burner',
          roomId,
          sealedMember: await sealIdentity(userId),
          memberTag: identityTag(userId)
        }).catch(() => {})

        await ctx.sendJsonToUser(
          host.userId,
          TransportOpCode.KEY_SYNC,
          { event: 'burner:receive', data: { roomId, ciphertext } },
          false,
          host.deviceId
        )

        if (msgId) await sendAck(ctx, userId, deviceId, msgId, { ok: true })
        break
      }
      case 'burner:reply': {
        if (
          !(await ctx.checkRateLimit(
            userId,
            'burner_message',
            BURNER_EVENT_RATE_LIMIT.limit,
            BURNER_EVENT_RATE_LIMIT.windowSeconds
          ))
        ) {
          if (msgId)
            await sendAck(ctx, userId, deviceId, msgId, { ok: false, error: 'RATE_LIMITED' })
          return
        }
        const { roomId, ciphertext } = data as { roomId: string; ciphertext: string }
        if (await ctx.redisClient.exists(`burner:terminated:${roomId}`)) {
          if (msgId)
            await sendAck(ctx, userId, deviceId, msgId, { ok: false, error: 'ROOM_TERMINATED' })
          return
        }
        const members = await openIdentityMembers(
          await ctx.pubClient.sMembers(`burner:room:${roomId}`)
        )
        // One multicast frame instead of one Redis publish per member.
        const recipients = members.filter((memberId) => memberId !== userId)
        if (recipients.length > 0) {
          await ctx.broadcastToUsers(recipients, TransportOpCode.KEY_SYNC, {
            event: 'burner:receive',
            data: { roomId, ciphertext }
          })
        }
        if (msgId)
          await sendAck(ctx, userId, deviceId, msgId, { ok: true, notified: members.length })
        break
      }
      case 'burner:destroy': {
        const { roomId } = data as { roomId: string }
        if (!roomId) return

        const host = await decodeBurnerHost(await ctx.redisClient.get(burnerHostKey(roomId)))
        if (!host || host.userId !== userId) {
          if (msgId) await sendAck(ctx, userId, deviceId, msgId, { ok: false, error: 'NOT_HOST' })
          return
        }

        await ctx.redisClient.set(`burner:terminated:${roomId}`, '1', {
          EX: BURNER_TERMINATED_TTL_SECONDS
        })
        const members = await openIdentityMembers(
          await ctx.pubClient.sMembers(`burner:room:${roomId}`)
        )
        if (members.length > 0) {
          await ctx.broadcastToUsers(members, TransportOpCode.KEY_SYNC, {
            event: 'burner:terminated',
            data: { roomId }
          })
        }
        await ctx.pubClient.del(`burner:room:${roomId}`)
        // Room is done: the host row is no longer needed (the terminated status stays
        // for the REST gate).
        await ctx.redisClient.del(burnerHostKey(roomId)).catch(() => {})
        if (msgId)
          await sendAck(ctx, userId, deviceId, msgId, { ok: true, notified: members.length })
        break
      }

      case 'message:deleted': {
        const {
          conversationId,
          id: messageId,
          targetRecipients
        } = data as { conversationId: string; id: string; targetRecipients?: string[] }
        if (!conversationId || !messageId) return

        const message = await ctx.prisma.message.findUnique({ where: { id: messageId } })
        // The sealed senderId must be opened before authorization can compare it.
        const openedSenderId = await openSenderId(message?.senderId)
        if (!message || openedSenderId !== userId) return
        if (message.conversationId !== conversationId) return

        await ctx.prisma.message.delete({ where: { id: messageId } })

        const requested =
          Array.isArray(targetRecipients) && targetRecipients.length > 0
            ? targetRecipients
            : openedSenderId
              ? [openedSenderId]
              : []
        const participants = new Set(
          await filterConversationParticipants(
            ctx.prisma as unknown as ConversationParticipantDb,
            conversationId,
            requested
          ).catch(() => [] as string[])
        )
        const recipients = Array.from(
          new Set(
            requested.filter(
              (targetId): targetId is string =>
                typeof targetId === 'string' && targetId !== userId && participants.has(targetId)
            )
          )
        )
        for (const targetId of recipients) {
          await emitEventToUser(ctx, targetId, 'message:deleted', {
            conversationId,
            id: messageId
          })
        }
        break
      }

      default:
        console.warn(`[RedisBridge] Unhandled generic event: ${event}`)
    }
  } catch (e) {
    console.error(`[RedisBridge] Error in handleKeySync:`, e)
  }
}

export async function handleWebRtcRelay(
  ctx: RealtimeContext,
  fromUserId: string,
  fromDeviceId: string | null,
  payload: { to?: string; type?: string; payload?: string },
  opCode: TransportOpCode
): Promise<void> {
  const decision = await relayCallSignal(ctx.redisClient, {
    fromUserId,
    fromDeviceId: fromDeviceId ?? null,
    payload
  }).catch(() => null)

  if (!decision) {
    incCounter(SECURITY_BLOCKS, { op: opcodeLabel(opCode), reason: 'call_token_unknown' })
    return
  }

  await ctx.sendJsonToUser(
    decision.target.userId,
    opCode,
    decision.envelope,
    opCode === TransportOpCode.WEBRTC_ICE,
    decision.target.deviceId ?? undefined
  )
}
