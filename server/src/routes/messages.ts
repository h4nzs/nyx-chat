// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { Router } from 'express'
import { prisma } from '../lib/prisma.js'
import { requireAuth } from '../middleware/auth.js'
import {
  assertConversationMatches,
  authenticateConversationHttpRequest,
  type ConversationTokenDb
} from '../utils/conversationAuth.js'
import { emitEventToUser, sendJsonToUser } from '../network/redisBridge.js'
import { TransportOpCode, MAX_MESSAGE_TTL_SECONDS } from '@nyx/shared'
import { toRawServerMessage, resolveRepliedToId } from '../utils/mappers.js'
import { encodeMessageContent } from '../utils/messageContent.js'
import { ApiError } from '../utils/errors.js'
import { deleteR2File } from '../utils/r2.js'
import { z } from 'zod'
import { zodValidate } from '../utils/validate.js'
import { sanitizeForLog } from '../utils/logger.js'
import {
  conversationScopedTag,
  credentialTokenMatches,
  hashCredentialToken,
  sealAtRest
} from '../utils/atRestSecrets.js'
import { identityTag } from '../utils/redisIdentity.js'
import { openMessageForClient, senderIdForStorage } from '../utils/senderIdentity.js'
import { verifyObjectKeyToken } from '../utils/uploadLimits.js'
import { env } from '../config.js'
import {
  filterConversationMembers,
  resolveRoutingUser,
  upsertMemberships,
  type ConversationMembershipLookup,
  type MembershipBatchPrisma
} from '../utils/routingIdentity.js'
import {
  reserveMessageSeq,
  parseMessageCursor,
  type SeqPrismaClient
} from '../utils/messageSequence.js'
import { messageTimeBucket } from '../utils/temporalBucket.js'
import { applyGroupReleaseJitter } from '../utils/releaseJitter.js'
import {
  isAddressedViewOnceRecipient,
  markViewOnceOpened,
  openedViewOnceIds,
  recordViewOnceRecipients
} from '../utils/viewOnceState.js'
import { ackPayloads, prismaPayloadAckDb, type PayloadAckRedisClient } from '../utils/payloadAck.js'
import {
  filterConversationParticipants,
  type ConversationParticipantDb
} from '../utils/conversationParticipants.js'
import { isReceiptCiphertext, MAX_RECEIPTS_PAGE, receiptExpiry } from '../utils/receiptBatches.js'
import {
  checkRestChatRateLimit,
  consumeRestChatRateLimit,
  REST_RECEIPT_RATE_LIMIT
} from '../utils/chatRateLimit.js'
import {
  blockedPairExists,
  resolveMembershipAccount,
  type BlockedUserDb,
  type MembershipAccountLookup
} from '../utils/blocking.js'
import { messageRequestState, type MessageRequestDb } from '../utils/messageRequests.js'
import { filterDeliveryRecipients, type DeliveryFilterDb } from '../utils/deliveryRecipients.js'
import { incCounter, PRIVACY_PASS, VIEW_ONCE_FINALIZE } from '../utils/metrics.js'
import { ppRedeemSendToken } from '../utils/privacyPass.js'
import { redisClient } from '../lib/redis.js'
import { sendPushNotifications } from '../utils/sendPushNotification.js'

const router: Router = Router()

const REST_HISTORY_RATE_LIMIT = { limit: 60, windowSeconds: 60 } as const
const CATCH_UP_PAGE_SIZE = 250
const CATCH_UP_MAX_CURSOR_AGE_MS = 14 * 24 * 60 * 60 * 1000

router.get('/:conversationId', async (req, res, next) => {
  try {
    const { conversationId } = req.params
    const reader = await authenticateConversationHttpRequest(
      prisma as unknown as ConversationTokenDb,
      req
    )
    assertConversationMatches(reader, conversationId)

    const readerUserId = await resolveMembershipAccount(
      prisma as unknown as MembershipAccountLookup,
      reader.membershipId
    ).catch(() => null)
    const requestState = readerUserId
      ? await messageRequestState(
          prisma as unknown as MessageRequestDb,
          conversationId,
          readerUserId
        )
      : null
    if (requestState === 'PENDING' || requestState === 'DECLINED') {
      return res.json({ items: [], hasMore: false, nextCursor: null, messageRequest: requestState })
    }

    if (
      !(await consumeRestChatRateLimit(
        redisClient,
        `${reader.tokenHash}:${reader.tokenEpoch}`,
        REST_HISTORY_RATE_LIMIT.limit,
        REST_HISTORY_RATE_LIMIT.windowSeconds,
        'history'
      ))
    ) {
      return res.status(429).json({ error: 'RATE_LIMITED: too many history requests' })
    }

    const now = new Date()
    const fourteenDaysAgo = new Date(now.getTime() - CATCH_UP_MAX_CURSOR_AGE_MS)

    const cursor = parseMessageCursor(req.query.before)
    const beforeSeq = cursor.kind === 'seq' ? cursor.seq : null
    const limitRaw =
      typeof req.query.limit === 'string' && /^\d+$/.test(req.query.limit)
        ? Number(req.query.limit)
        : NaN
    const take =
      Number.isSafeInteger(limitRaw) && limitRaw > 0
        ? Math.min(limitRaw, CATCH_UP_PAGE_SIZE)
        : CATCH_UP_PAGE_SIZE

    const retentionWindow = { gt: fourteenDaysAgo }
    const seqWindow = beforeSeq !== null ? { lt: beforeSeq } : undefined

    const messageWhere = {
      conversationId,
      content: { not: null },
      createdAt: retentionWindow,
      ...(seqWindow ? { seq: seqWindow } : {}),
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }]
    }

    const messages = await prisma.message.findMany({
      where: messageWhere,
      take: take + 1,
      orderBy: [{ seq: 'desc' }]
    })

    const hasMore = messages.length > take
    const page = hasMore ? messages.slice(0, take) : messages

    const systemMessagesDesc = await prisma.message.findMany({
      where: {
        conversationId,
        type: 'SYSTEM',
        content: { not: null },
        createdAt: retentionWindow,
        ...(seqWindow ? { seq: seqWindow } : {}),
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }]
      },
      orderBy: [{ seq: 'desc' }],
      take: 50
    })

    const firstSystemMessage =
      systemMessagesDesc.length >= 50
        ? await prisma.message.findFirst({
            where: {
              conversationId,
              type: 'SYSTEM',
              content: { not: null },
              createdAt: retentionWindow,
              ...(seqWindow ? { seq: seqWindow } : {}),
              OR: [{ expiresAt: null }, { expiresAt: { gt: now } }]
            },
            orderBy: [{ seq: 'asc' }, { createdAt: 'asc' }]
          })
        : null

    const allMessagesMap = new Map()
    ;[...page, ...systemMessagesDesc].forEach((msg) => allMessagesMap.set(msg.id, msg))
    if (firstSystemMessage) allMessagesMap.set(firstSystemMessage.id, firstSystemMessage)

    const mergedMessages = Array.from(allMessagesMap.values()).sort(
      (a, b) => (b.seq ?? 0) - (a.seq ?? 0)
    )

    const viewOnceIds = mergedMessages.filter((msg) => msg.isViewOnce === true).map((msg) => msg.id)
    let openedViewOnce: Set<string>
    try {
      openedViewOnce = await openedViewOnceIds(redisClient, {
        conversationId,
        readerTag: reader.readerTag,
        messageIds: viewOnceIds
      })
    } catch (error) {
      // Fail closed: if the opened set is unavailable, hide every view-once row.
      console.warn('[ViewOnce] opened-state read failed; hiding view-once content', error)
      openedViewOnce = new Set(viewOnceIds)
    }

    const safeMessages = await Promise.all(
      mergedMessages.map(async (msg) => {
        const opened = await openMessageForClient(msg)
        const mapped = toRawServerMessage(opened)
        const realReply = await resolveRepliedToId(msg.repliedToId)
        if (realReply) mapped.repliedToId = realReply
        if (openedViewOnce.has(msg.id)) {
          mapped.content = null
          ;(mapped as unknown as { isViewed?: boolean }).isViewed = true
        }
        return mapped
      })
    )

    const items = safeMessages.reverse()

    const oldestUserMessage = page.length > 0 ? page[page.length - 1] : null
    const nextCursor =
      hasMore && oldestUserMessage && typeof oldestUserMessage.seq === 'number'
        ? String(oldestUserMessage.seq)
        : null

    res.json({ items, hasMore, nextCursor })
  } catch (error) {
    next(error)
  }
})

const REST_SEND_DEDUPE_TTL_SECONDS = 24 * 60 * 60
const REST_SEND_DEDUPE_PENDING_TTL_SECONDS = 60

function restSendDedupeKey(conversationId: string, senderId: string, key: string): string {
  return `nyx:rest_send:${conversationId}:${identityTag(senderId)}:${hashCredentialToken(key)}`
}

async function claimRestSendSlot(key: string): Promise<'reserved' | 'exists' | 'unavailable'> {
  try {
    const result = await redisClient.set(key, 'pending', {
      NX: true,
      EX: REST_SEND_DEDUPE_PENDING_TTL_SECONDS
    })
    return result === 'OK' ? 'reserved' : 'exists'
  } catch {
    return 'unavailable'
  }
}

router.post(
  '/',
  zodValidate({
    body: z
      .object({
        conversationId: z.string().min(1),
        // PQ-v2 1:1 handshakes (X3DH initiator ciphertexts + ML-DSA signature) can exceed 20 KB.
        content: z.string().max(65536).optional().nullable(),
        sessionId: z.string().optional().nullable(),
        tempId: z.union([z.string(), z.number()]).optional(),
        expiresIn: z.number().int().positive().max(MAX_MESSAGE_TTL_SECONDS).optional().nullable(),
        isViewOnce: z.boolean().optional(),
        deleteSecret: z.string().min(32).max(128).optional(),
        repliedToId: z.string().min(1).max(128).optional(),
        senderPseudonym: z.string().min(1).max(128).optional(),
        targetRecipients: z
          .array(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/))
          .max(500)
          .optional(),
        targetDeliveryTokens: z
          .record(
            z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
            z.string().regex(/^[A-Za-z0-9_-]{43}$/)
          )
          .optional(),
        pushPayloads: z
          .record(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), z.string().max(8192))
          .optional(),
        ppProof: z
          .string()
          .regex(/^[A-Za-z0-9_-]{43}$/, 'invalid privacy pass proof')
          .optional(),
        idempotencyKey: z.string().min(16).max(128).optional()
      })
      .refine((data) => data.content, { message: 'Message must contain content' })
  }),
  async (req, res, next) => {
    let dedupeKey: string | null = null
    let dedupeReserved = false
    try {
      const reader = await authenticateConversationHttpRequest(
        prisma as unknown as ConversationTokenDb,
        req
      )
      const respondWithStoredSend = async (storedId: string): Promise<boolean> => {
        const existing = await prisma.message.findUnique({ where: { id: storedId } })
        if (!existing) return false
        const safe = toRawServerMessage(await openMessageForClient(existing))
        safe.repliedToId = (await resolveRepliedToId(existing.repliedToId)) ?? undefined
        if (tempId !== undefined) {
          safe.tempId = typeof tempId === 'string' ? parseInt(tempId, 10) : tempId
        }
        res.status(201).json(safe)
        return true
      }

      const {
        conversationId,
        content,
        sessionId,
        tempId,
        expiresIn,
        isViewOnce,
        deleteSecret,
        repliedToId,
        senderPseudonym,
        pushPayloads,
        ppProof
      } = req.body
      assertConversationMatches(reader, conversationId)

      const rateVerdict = await checkRestChatRateLimit(
        redisClient,
        `${reader.tokenHash}:${reader.tokenEpoch}`
      )
      if (rateVerdict === 'limited') {
        return res.status(429).json({ error: 'CHAT_RATE_LIMIT' })
      }
      // The token is the whole authorization. The account is resolved only for the
      // block/request checks that need it; Redis down is not a licence to flood:
      // verified accounts stay availability-first, unverified ones fail closed.
      const senderUserId = await resolveMembershipAccount(
        prisma as unknown as MembershipAccountLookup,
        reader.membershipId
      ).catch(() => null)
      if (rateVerdict === 'unavailable') {
        const verified = senderUserId
          ? await prisma.user
              .findUnique({ where: { id: senderUserId }, select: { isVerified: true } })
              .then((account) => account?.isVerified === true)
              .catch(() => false)
          : false
        if (!verified) {
          return res
            .status(503)
            .set('Retry-After', '5')
            .json({ error: 'CHAT_RATE_LIMIT_UNAVAILABLE' })
        }
      }

      dedupeKey =
        typeof req.body.idempotencyKey === 'string'
          ? restSendDedupeKey(conversationId, reader.membershipId, req.body.idempotencyKey)
          : null
      // Resolve an existing idempotent send before spending the (single-use) proof,
      // so a retry after a lost response returns the stored message instead of 403.
      if (dedupeKey) {
        let storedId = await redisClient.get(dedupeKey).catch(() => null)
        if (storedId === 'pending') {
          await new Promise((resolve) => setTimeout(resolve, 200))
          storedId = await redisClient.get(dedupeKey).catch(() => null)
        }
        if (storedId === 'pending') {
          return res.status(503).set('Retry-After', '1').json({ error: 'SEND_IN_PROGRESS' })
        }
        if (storedId) {
          if (await respondWithStoredSend(storedId)) return
          await redisClient.del(dedupeKey).catch(() => {})
        }
      }

      const messageAt = messageTimeBucket()
      const ttlMs =
        expiresIn && typeof expiresIn === 'number' && expiresIn > 0
          ? expiresIn * 1000
          : 14 * 24 * 60 * 60 * 1000
      const finalExpiresAt = new Date(messageAt.getTime() + ttlMs)

      const conversation = await prisma.conversation.findUnique({
        where: { id: conversationId },
        select: { id: true, groupState: { select: { groupEpoch: true } } }
      })
      if (!conversation) {
        throw new ApiError(404, 'Conversation not found')
      }

      if (conversation.groupState == null && senderUserId) {
        const senderRequestState = await messageRequestState(
          prisma as unknown as MessageRequestDb,
          conversationId,
          senderUserId
        )
        if (senderRequestState === 'PENDING' || senderRequestState === 'DECLINED') {
          return res.status(403).json({ error: 'MESSAGE_REQUEST_REQUIRED' })
        }
      }

      const requestedRecipients = req.body.targetRecipients as string[] | undefined
      const targetDeliveryTokens = req.body.targetDeliveryTokens as
        | Record<string, string>
        | undefined

      // A 1:1 conversation is one shared timeline: the row cannot be withheld from
      // one side, so a block has to refuse the send instead of dropping it.
      if (conversation.groupState == null && senderUserId) {
        const memberRows = await prisma.userHiddenConversation.findMany({
          where: { conversationId },
          select: { userId: true }
        })
        const memberIds = (
          await Promise.all(memberRows.map((row) => resolveRoutingUser(row.userId)))
        ).filter((id): id is string => typeof id === 'string' && id.length > 0)
        const blockCandidates = Array.from(
          new Set([
            ...memberIds,
            ...(Array.isArray(requestedRecipients) ? requestedRecipients : [])
          ])
        )
        if (
          await blockedPairExists(prisma as unknown as BlockedUserDb, senderUserId, blockCandidates)
        ) {
          return res.status(403).json({ error: 'SEND_REJECTED' })
        }
      }

      const roster =
        Array.isArray(requestedRecipients) && requestedRecipients.length > 0
          ? new Set(
              await filterConversationMembers(
                prisma as unknown as ConversationMembershipLookup,
                conversationId,
                requestedRecipients,
                { verifiedOnly: true }
              )
            )
          : undefined

      if (dedupeKey) {
        const claim = await claimRestSendSlot(dedupeKey)
        if (claim === 'reserved') {
          dedupeReserved = true
        } else if (claim === 'unavailable') {
          dedupeKey = null
        } else {
          await new Promise((resolve) => setTimeout(resolve, 200))
          const storedId = await redisClient.get(dedupeKey).catch(() => null)
          if (storedId && storedId !== 'pending') {
            if (await respondWithStoredSend(storedId)) return
            await redisClient.del(dedupeKey).catch(() => {})
            const reclaimed = await claimRestSendSlot(dedupeKey)
            if (reclaimed === 'reserved') {
              dedupeReserved = true
            } else if (reclaimed === 'unavailable') {
              dedupeKey = null
            }
          }
          if (!dedupeReserved && dedupeKey) {
            return res.status(503).set('Retry-After', '1').json({ error: 'SEND_IN_PROGRESS' })
          }
        }
      }

      const sendProofRequired = process.env.PP_SEND_REQUIRED === '1'
      if (ppProof || sendProofRequired) {
        const outcome = ppProof
          ? await ppRedeemSendToken(
              redisClient,
              conversationId,
              conversation.groupState?.groupEpoch ?? 0,
              ppProof
            )
          : 'invalid'
        incCounter(PRIVACY_PASS, {
          route: 'send',
          result: outcome === 'ok' ? 'ok' : 'denied'
        })
        if (outcome !== 'ok') {
          if (dedupeKey && dedupeReserved) {
            await redisClient.del(dedupeKey).catch(() => {})
            dedupeReserved = false
          }
          return res
            .status(403)
            .json({ error: outcome === 'spent' ? 'PP_PROOF_SPENT' : 'PP_PROOF_REQUIRED' })
        }
      }

      if (Array.isArray(requestedRecipients)) {
        const membershipInputs: Array<{ userId: string; token: string; tokenEpoch: number }> = []
        for (const targetId of requestedRecipients) {
          const targetToken = targetDeliveryTokens?.[targetId]
          if (!targetToken) continue
          membershipInputs.push({
            userId: targetId,
            token: targetToken,
            tokenEpoch: conversation.groupState?.groupEpoch ?? 0
          })
        }
        if (membershipInputs.length > 0) {
          try {
            await upsertMemberships(
              prisma as unknown as MembershipBatchPrisma,
              conversationId,
              membershipInputs,
              { createOnly: true }
            )
          } catch (e) {
            console.error('[OpaqueMailbox] failed to write recipient membership:', e)
            throw new ApiError(503, 'CONVERSATION_MEMBERSHIP_UNAVAILABLE')
          }
        }
      }

      const targetRecipients = Array.isArray(requestedRecipients)
        ? (
            await filterConversationParticipants(
              prisma as unknown as ConversationParticipantDb,
              conversationId,
              requestedRecipients,
              roster
            )
          ).filter(
            (targetId) => conversationScopedTag(conversationId, targetId) !== reader.readerTag
          )
        : undefined

      const deliverableRecipients =
        targetRecipients && senderUserId
          ? await filterDeliveryRecipients(prisma as unknown as DeliveryFilterDb, {
              conversationId,
              senderUserId,
              targetUserIds: targetRecipients,
              checkPendingRequests: conversation.groupState == null
            })
          : targetRecipients
      const heldForRecipients =
        conversation.groupState == null &&
        Array.isArray(targetRecipients) &&
        targetRecipients.length > 0 &&
        (!Array.isArray(deliverableRecipients) ||
          deliverableRecipients.length < targetRecipients.length)

      const newMessageRaw = await prisma.$transaction(async (tx) => {
        const seq = await reserveMessageSeq(tx as unknown as SeqPrismaClient, conversationId)
        const created = await tx.message.create({
          data: {
            conversationId,
            senderId: await senderIdForStorage({
              isGroup: conversation.groupState != null,
              senderPseudonym
            }),
            content: encodeMessageContent(content, 'USER'),
            sessionId: sessionId ? await sealAtRest(sessionId) : null,
            repliedToId: repliedToId ? await sealAtRest(repliedToId) : null,
            seq,
            createdAt: messageAt,
            expiresAt: finalExpiresAt,
            isViewOnce: isViewOnce === true,
            deleteSecret: deleteSecret ? hashCredentialToken(deleteSecret) : null
          }
        })
        return created
      })

      if (dedupeKey) {
        await redisClient
          .set(dedupeKey, newMessageRaw.id, { EX: REST_SEND_DEDUPE_TTL_SECONDS })
          .catch((e: unknown) => console.warn('[Dedupe] failed to store the REST slot:', e))
        dedupeReserved = false
      }

      const safeMessage = toRawServerMessage(await openMessageForClient(newMessageRaw))
      if (repliedToId) safeMessage.repliedToId = repliedToId

      if (tempId !== undefined) {
        if (typeof tempId === 'number') {
          safeMessage.tempId = tempId
        } else if (typeof tempId === 'string') {
          safeMessage.tempId = /^\d+$/.test(tempId) ? parseInt(tempId, 10) : tempId
        }
      }

      res.status(201).json({ ...safeMessage, held: heldForRecipients })

      if (
        isViewOnce === true &&
        Array.isArray(deliverableRecipients) &&
        deliverableRecipients.length > 0
      ) {
        await recordViewOnceRecipients(
          redisClient,
          prisma as unknown as ConversationParticipantDb,
          {
            conversationId,
            messageId: newMessageRaw.id,
            senderTag: reader.readerTag,
            recipients: deliverableRecipients,
            expiresAt: finalExpiresAt
          }
        ).catch((e: unknown) => console.warn('[ViewOnce] failed to record recipients:', e))
      }

      if (Array.isArray(deliverableRecipients) && deliverableRecipients.length > 0) {
        await applyGroupReleaseJitter(conversation.groupState != null)
        await Promise.all(
          deliverableRecipients.map(async (targetIdRaw) => {
            const targetId = String(targetIdRaw)
            await sendJsonToUser(targetId, TransportOpCode.CHAT_MESSAGE, safeMessage).catch(
              (e: unknown) => console.warn('[OpaqueMailbox] recipient relay failed:', e)
            )
          })
        )
      }

      if (Array.isArray(deliverableRecipients) && deliverableRecipients.length > 0) {
        void (async () => {
          const pushRecipients =
            conversation.groupState == null
              ? await filterConversationMembers(
                  prisma as unknown as ConversationMembershipLookup,
                  conversationId,
                  deliverableRecipients,
                  { verifiedOnly: true }
                )
              : deliverableRecipients
          if (pushRecipients.length === 0) return
          await sendPushNotifications(pushRecipients, {
            type: pushPayloads ? 'ENCRYPTED_MESSAGE' : 'GENERIC_MESSAGE',
            conversationId,
            data: { pushPayloadMap: pushPayloads }
          })
        })().catch((e: unknown) => {
          console.error('[OpaqueMailbox] failed to send push notifications:', e)
        })
      }
    } catch (error) {
      if (dedupeKey && dedupeReserved) {
        await redisClient.del(dedupeKey).catch(() => {})
      }
      next(error)
    }
  }
)

router.post(
  '/:conversationId/view-once-opened',
  zodValidate({
    body: z
      .object({
        messageId: z.string().min(1).max(128),
        targetRecipient: z.string().min(1).max(64).optional()
      })
      .strict()
  }),
  async (req, res, next) => {
    try {
      const { conversationId } = req.params as { conversationId: string }
      const reader = await authenticateConversationHttpRequest(
        prisma as unknown as ConversationTokenDb,
        req
      )
      assertConversationMatches(reader, conversationId)
      const { messageId, targetRecipient } = req.body as {
        messageId: string
        targetRecipient?: string
      }

      if (
        !(await consumeRestChatRateLimit(
          redisClient,
          `${reader.tokenHash}:${reader.tokenEpoch}`,
          120,
          60,
          'view_once'
        ))
      ) {
        throw new ApiError(429, 'CHAT_RATE_LIMIT')
      }

      const msg = await prisma.message.findUnique({
        where: { id: messageId },
        select: {
          conversationId: true,
          isViewOnce: true,
          expiresAt: true,
          conversation: { select: { groupState: { select: { conversationId: true } } } }
        }
      })
      if (!msg || msg.conversationId !== conversationId || msg.isViewOnce !== true) {
        return res.status(404).json({ error: 'VIEW_ONCE_NOT_FOUND' })
      }

      const addressed = await isAddressedViewOnceRecipient(redisClient, {
        messageId,
        conversationId,
        readerTag: reader.readerTag
      }).catch(() => null)
      const isGroup = msg.conversation?.groupState != null
      if (addressed === false || (addressed === null && isGroup)) {
        return res.status(403).json({ error: 'NOT_ADDRESSED' })
      }

      const viewOnceState = isGroup
        ? await markViewOnceOpened(redisClient, {
            messageId,
            conversationId,
            readerTag: reader.readerTag,
            expiresAt: msg.expiresAt
          }).catch(() => null)
        : null

      if (!isGroup) {
        await prisma.message.delete({ where: { id: messageId } }).catch(() => {})
      } else if (viewOnceState?.allOpened) {
        await prisma.message.delete({ where: { id: messageId } }).catch(() => {})
      }
      incCounter(VIEW_ONCE_FINALIZE, {
        result: !isGroup ? 'direct' : viewOnceState?.allOpened ? 'completed' : 'pending'
      })

      if (targetRecipient) {
        const [target] = await filterConversationParticipants(
          prisma as unknown as ConversationParticipantDb,
          conversationId,
          [targetRecipient]
        )
        if (target) {
          await emitEventToUser(target, 'message:viewed', { messageId, conversationId }).catch(
            (e: unknown) => console.warn('[ViewOnce] viewed relay failed:', e)
          )
        }
      }

      res.status(204).end()
    } catch (error) {
      next(error)
    }
  }
)

router.delete('/:id', requireAuth, async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const userId = req.user.id
    const messageId = String(req.params.id)
    const r2Key = req.query.r2Key ? String(req.query.r2Key) : undefined
    const r2KeyToken = req.query.r2KeyToken ? String(req.query.r2KeyToken) : undefined
    // The blind-delete token rides REST too, so the realtime path is not the only
    // way to prove ownership of the ciphertext.
    const deleteToken = req.headers['x-delete-token']

    const message = (await prisma.message.findUnique({
      where: { id: messageId },
      select: { deleteSecret: true }
    })) as { deleteSecret: string | null } | null

    if (!message) {
      return res.status(404).json({ error: 'Message not found' })
    }
    if (!message.deleteSecret) {
      return res
        .status(403)
        .json({ error: 'BLIND_AUTH_REQUIRED: Message cannot be deleted (no delete secret)' })
    }
    if (
      !credentialTokenMatches(
        message.deleteSecret,
        typeof deleteToken === 'string' ? deleteToken : ''
      )
    ) {
      return res.status(403).json({ error: 'BLIND_AUTH_REQUIRED: Invalid X-Delete-Token' })
    }

    if (r2Key) {
      if (!verifyObjectKeyToken(userId, r2Key, r2KeyToken, env.jwtSecret)) {
        console.warn(
          '[Security] User',
          sanitizeForLog(userId),
          'attempted to delete unauthorized/invalid file:',
          sanitizeForLog(String(r2Key).slice(0, 120))
        )
        return res.status(403).json({ error: 'Unauthorized file deletion' })
      } else {
        const safeR2Key = r2Key
        console.log('[R2] Deleting blind attachment:', sanitizeForLog(safeR2Key))
        try {
          await deleteR2File(safeR2Key)
          await prisma.uploadedObject.deleteMany({ where: { objectKey: safeR2Key } })
        } catch (err) {
          const errorMessage = err instanceof Error ? err.message : String(err)
          console.error(
            '[R2] Failed to delete blind file:',
            sanitizeForLog(safeR2Key),
            ':',
            sanitizeForLog(errorMessage)
          )
          return res.status(500).json({ error: 'Failed to delete file from storage' })
        }
      }
    }

    try {
      await prisma.message.delete({ where: { id: messageId } })
    } catch (e) {
      if ((e as { code?: string }).code !== 'P2025') {
        console.error('[Messages] Failed to delete message:', e)
        return res.status(500).json({ error: 'Failed to delete message' })
      }
    }

    res.status(204).send()
  } catch (error) {
    next(error)
  }
})

router.post('/:conversationId/receipts', async (req, res, next) => {
  try {
    const { conversationId } = req.params
    const reader = await authenticateConversationHttpRequest(
      prisma as unknown as ConversationTokenDb,
      req
    )
    assertConversationMatches(reader, conversationId)
    const body = (req.body ?? {}) as { ciphertext?: unknown; targetRecipient?: unknown }

    if (!isReceiptCiphertext(body.ciphertext)) {
      throw new ApiError(400, 'INVALID_RECEIPT: ciphertext must be base64url up to 16 KB')
    }
    if (
      typeof body.targetRecipient !== 'string' ||
      body.targetRecipient.length === 0 ||
      body.targetRecipient.length > 64
    ) {
      throw new ApiError(400, 'INVALID_RECEIPT_TARGET: targetRecipient required')
    }
    if (
      !(await consumeRestChatRateLimit(
        redisClient,
        `${reader.tokenHash}:${reader.tokenEpoch}`,
        REST_RECEIPT_RATE_LIMIT.limit,
        REST_RECEIPT_RATE_LIMIT.windowSeconds,
        'receipt'
      ))
    ) {
      throw new ApiError(429, 'Too many receipts, slow down.')
    }

    const db = prisma as unknown as ConversationParticipantDb
    const [target] = await filterConversationParticipants(db, conversationId, [
      body.targetRecipient
    ])
    if (!target) {
      return res.status(403).json({ error: 'TARGET_NOT_PARTICIPANT' })
    }

    const createdAt = messageTimeBucket()
    const batch = await prisma.receiptBatch.create({
      data: {
        conversationId,
        readerTag: reader.readerTag,
        ciphertext: body.ciphertext,
        createdAt,
        expiresAt: receiptExpiry(createdAt)
      },
      select: { id: true, createdAt: true }
    })

    res.status(201).json({ id: batch.id, createdAt: batch.createdAt.toISOString() })

    await sendJsonToUser(target, TransportOpCode.KEY_SYNC, {
      event: 'receipt:batch',
      msgId: '',
      data: {
        conversationId,
        id: batch.id,
        ciphertext: body.ciphertext,
        createdAt: batch.createdAt.toISOString()
      }
    }).catch((e: unknown) => console.warn('[Receipt] relay failed:', e))
  } catch (error) {
    next(error)
  }
})

router.get('/:conversationId/receipts', async (req, res, next) => {
  try {
    const { conversationId } = req.params
    const reader = await authenticateConversationHttpRequest(
      prisma as unknown as ConversationTokenDb,
      req
    )
    assertConversationMatches(reader, conversationId)

    const afterRaw = typeof req.query.after === 'string' ? req.query.after : ''
    const after = /^\d+$/.test(afterRaw) ? BigInt(afterRaw) : null
    const cursor = after === null ? {} : { seq: { gt: after } }

    const batches = await prisma.receiptBatch.findMany({
      where: {
        conversationId,
        expiresAt: { gt: new Date() },
        ...cursor
      },
      orderBy: { seq: 'asc' },
      take: MAX_RECEIPTS_PAGE,
      select: { id: true, seq: true, ciphertext: true, createdAt: true }
    })

    const last = batches[batches.length - 1]
    res.json({
      batches: batches.map((batch) => ({
        id: batch.id,
        seq: batch.seq.toString(),
        ciphertext: batch.ciphertext,
        createdAt: batch.createdAt.toISOString()
      })),
      nextCursor:
        batches.length === MAX_RECEIPTS_PAGE && last ? { after: last.seq.toString() } : null
    })
  } catch (error) {
    next(error)
  }
})

router.post(
  '/:conversationId/ack',
  zodValidate({ body: z.object({ ackedSeq: z.number().int().nonnegative() }) }),
  async (req, res, next) => {
    try {
      const conversationId = req.params.conversationId as string
      const reader = await authenticateConversationHttpRequest(
        prisma as unknown as ConversationTokenDb,
        req
      )
      assertConversationMatches(reader, conversationId)
      if (
        !(await consumeRestChatRateLimit(
          redisClient,
          `${reader.tokenHash}:${reader.tokenEpoch}`,
          REST_RECEIPT_RATE_LIMIT.limit,
          REST_RECEIPT_RATE_LIMIT.windowSeconds,
          'ack'
        ))
      ) {
        throw new ApiError(429, 'Too many acks, slow down.')
      }

      const result = await ackPayloads(
        redisClient as unknown as PayloadAckRedisClient,
        prismaPayloadAckDb(prisma),
        {
          conversationId,
          readerTag: reader.readerTag,
          ackedSeq: (req.body as { ackedSeq: number }).ackedSeq
        }
      )
      res.json({ ackedSeq: result.clamped, floor: result.floor, deleted: result.deleted })
    } catch (error) {
      next(error)
    }
  }
)

export default router
