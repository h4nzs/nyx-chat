// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { Router, type Request } from 'express'
import { prisma } from '../lib/prisma.js'
import { requireAuth } from '../middleware/auth.js'
import { ApiError } from '../utils/errors.js'
import { zodValidate } from '../utils/validate.js'
import { emitEventToUsers, emitEventToUser } from '../network/redisBridge.js'
import { redisClient } from '../lib/redis.js'
import {
  hoistConvoKeys,
  toConversation,
  asConversationId,
  asUserId,
  type RawConversationData,
  type HoistedConversation
} from '../utils/mappers.js'
import { hashCredentialToken } from '../utils/atRestSecrets.js'
import {
  groupTokenExpiry,
  hashGroupToken,
  newOpaqueToken,
  rotateGroupToken,
  type GroupTokenDb
} from '../utils/groupTokens.js'
import { consumeRestChatRateLimit } from '../utils/chatRateLimit.js'
import { blockedPairExists, type BlockedUserDb } from '../utils/blocking.js'
import {
  createMessageRequests,
  decideMessageRequest,
  messageRequestState,
  type MessageRequestDb
} from '../utils/messageRequests.js'
import {
  NEW_CHAT_PAIR_DAILY_LIMIT,
  newChatDay,
  newChatPairKey,
  reserveDailyCounter,
  releaseDailyCounter
} from '../utils/newChatQuota.js'
import { extractHeader } from '../utils/adminCapability.js'
import {
  authorizeMemberMutation,
  authorizeMemberRemoval,
  authorizeMemberLeave,
  authorizeDetailsWrite,
  authorizeKeyRotation,
  authorizeGroupPurge,
  type GroupAccessDb
} from '../utils/groupAccess.js'
import { identityTag } from '../utils/redisIdentity.js'
import { sanitizeGroupMetadataBlob } from '../utils/groupMetadataBlob.js'
import { storeGroupInviteBootstrap, type GroupInviteRedis } from '../utils/groupInviteBootstrap.js'
import { issueMailboxGrantByHash, type MailboxGrantDb } from '../utils/mailboxCredential.js'
import {
  assertConversationMatches,
  authenticateConversationRequest,
  bodyDigestOf,
  type ConversationTokenDb
} from '../utils/conversationAuth.js'
import { messageTimeBucket } from '../utils/temporalBucket.js'
import {
  upsertMemberships,
  deleteMembership,
  removeMembershipAndNotify,
  enrollMembershipToken,
  membershipTokenEpoch,
  filterConversationMembers,
  revokeMailboxForRows,
  type MembershipPrisma,
  type MembershipBatchPrisma,
  type MembershipTokenEnrollDb
} from '../utils/routingIdentity.js'
import { deriveGroupInviteClaimTag, type Conversation } from '@nyx/shared'
import {
  addParticipantsBodySchema,
  createConversationBodySchema,
  MAX_CONVERSATION_PARTICIPANTS,
  missingDeliveryTokens,
  removeParticipantBodySchema,
  updateConversationDetailsBodySchema
} from '../utils/conversationSchemas.js'
import {
  authorizeInitialSessionKeys,
  type SessionKeyRelayGuardDb
} from '../utils/sessionKeyRelayGuard.js'
const router: Router = Router()

router.get('/:id/metadata', async (req: Request, res, next) => {
  try {
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody
    const reader = await authenticateConversationRequest(prisma as unknown as ConversationTokenDb, {
      headers: req.headers as Record<string, unknown>,
      method: req.method,
      path: req.baseUrl + req.path,
      bodyDigest: bodyDigestOf(rawBody)
    })
    const id = req.params.id as string
    assertConversationMatches(reader, id)

    const conversation = await prisma.conversation.findUnique({
      where: { id },
      include: { groupState: { select: { encryptedMetadata: true, groupEpoch: true } } }
    })
    if (!conversation) return res.status(404).json({ error: 'Conversation not found' })
    const safeConversation = toConversation(hoistConvoKeys(conversation as RawConversationData))
    safeConversation.participants = []
    res.json(safeConversation)
  } catch (error) {
    next(error)
  }
})

router.use(requireAuth)

router.get('/:id/message-request', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const status = await messageRequestState(
      prisma as unknown as MessageRequestDb,
      req.params.id as string,
      req.user.id
    )
    res.json({ status })
  } catch (error) {
    next(error)
  }
})

const groupDb = prisma as unknown as GroupAccessDb

async function rememberMailboxGrantByHash(
  mailboxGrantHash: string,
  tagSeed: string
): Promise<void> {
  try {
    await issueMailboxGrantByHash(prisma as unknown as MailboxGrantDb, {
      tokenHash: mailboxGrantHash,
      tagSeed
    })
  } catch (error) {
    // Grant renewal via membership-token heals a missed write on first use.
    console.warn('[OpaqueMailbox] Failed to store mailbox grant:', error)
  }
}

async function purgeGroupConversation(conversationId: string): Promise<void> {
  const rows = await prisma.userHiddenConversation.findMany({
    where: { conversationId },
    select: { mailboxGrantHash: true, mailboxTagSeed: true }
  })
  await prisma.conversation.delete({ where: { id: conversationId } })
  await revokeMailboxForRows(prisma, rows)
}

router.post('/', zodValidate({ body: createConversationBodySchema }), async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const creatorId = req.user.id
    const { userIds, isGroup, encryptedMetadata, initialSession, deliveryTokens, mailboxTokens } =
      req.body as {
        userIds: string[]
        isGroup?: boolean
        encryptedMetadata?: string | null
        initialSession?: {
          sessionId: string
          initialKeysPerDevice: Record<string, string>
          initiatorCiphertextsPerDevice: Record<string, string>
        }
        deliveryTokens?: Record<string, string>
        mailboxTokens?: Record<string, string>
      }

    const allUserIds = Array.from(new Set([...userIds, creatorId]))
    if (isGroup === true && missingDeliveryTokens(allUserIds, deliveryTokens).length > 0) {
      return res.status(400).json({ error: 'DELIVERY_TOKEN_REQUIRED' })
    }
    const deliveryTokenMap: Record<string, string> = { ...deliveryTokens }
    for (const uid of allUserIds) {
      if (typeof deliveryTokenMap[uid] !== 'string') deliveryTokenMap[uid] = newOpaqueToken()
    }
    const mailboxTokenMap = isGroup === true ? deliveryTokenMap : (mailboxTokens ?? {})

    const rawAdminSecretHash = req.body.adminSecretHash
    if (isGroup === true && typeof rawAdminSecretHash !== 'string') {
      return res.status(400).json({ error: 'adminSecretHash required for groups' })
    }
    const adminSecretHash =
      typeof rawAdminSecretHash === 'string' && isGroup === true ? rawAdminSecretHash : null
    if (adminSecretHash !== null && !/^[a-f0-9]{64}$/.test(adminSecretHash)) {
      return res.status(400).json({ error: 'Invalid adminSecretHash format' })
    }

    // Checked before any counter moves, so a blocked attempt never spends the
    // day's budget. The answer names no pair: naming the block would tell the
    // creator that the invited account blocked them.
    if (await blockedPairExists(prisma as unknown as BlockedUserDb, creatorId, allUserIds)) {
      return res.status(403).json({ error: 'CONTACT_UNAVAILABLE' })
    }

    // The verification flag decides whether the sandbox counter applies, so it is
    // read before any counter moves.
    const today = newChatDay()
    const creator = await prisma.user.findUnique({
      where: { id: creatorId },
      select: { isVerified: true }
    })

    const sandboxKey = `sandbox:newchat:${identityTag(creatorId)}:${today}`
    const pairTarget = isGroup === true ? null : userIds.length === 1 ? userIds[0] : null
    const pairKey = pairTarget ? newChatPairKey(creatorId, pairTarget, today) : null

    let sandboxCount = 0
    if (!creator?.isVerified) {
      sandboxCount = await reserveDailyCounter(redisClient, sandboxKey, 3)
      if (sandboxCount === -1) {
        return res
          .status(403)
          .json({ error: 'SANDBOX_LIMIT: Unverified users can only create 3 new chats per day.' })
      }
    }

    // Verified accounts skip the sandbox quota, so every account is also limited
    // per pair: a verified account could otherwise flood one target's list.
    let pairCount = 0
    if (pairKey) {
      pairCount = await reserveDailyCounter(redisClient, pairKey, NEW_CHAT_PAIR_DAILY_LIMIT)
      if (pairCount === -1) {
        if (!creator?.isVerified && sandboxCount > 0) {
          await releaseDailyCounter(redisClient, sandboxKey, sandboxCount)
        }
        return res.status(429).json({ error: 'NEW_CHAT_LIMIT' })
      }
    }

    const authSecret = newOpaqueToken()

    let newConversation
    try {
      newConversation = await prisma.$transaction(async (tx) => {
        const convo = await tx.conversation.create({
          data: {
            ...(isGroup === true
              ? {
                  groupState: {
                    create: {
                      encryptedMetadata: sanitizeGroupMetadataBlob(encryptedMetadata),
                      authSecret: hashCredentialToken(authSecret),
                      groupTokenExpiresAt: groupTokenExpiry(),
                      epochRotatedAt: new Date(),
                      adminSecretHash
                    }
                  }
                }
              : {}),
            createdAt: messageTimeBucket()
          },
          include: { groupState: true }
        })

        if (initialSession) {
          const { sessionId, initialKeysPerDevice, initiatorCiphertextsPerDevice } = initialSession
          const authorized = await authorizeInitialSessionKeys(
            tx as unknown as SessionKeyRelayGuardDb,
            {
              allowedUserIds: allUserIds,
              initialKeysPerDevice,
              initiatorCiphertextsPerDevice
            }
          )
          if (!authorized.ok) {
            throw new ApiError(authorized.status, authorized.error)
          }
          await tx.sessionKey.createMany({
            data: authorized.entries.map((entry) => ({
              conversationId: convo.id,
              deviceId: entry.deviceId,
              sessionId,
              encryptedKey: Buffer.from(entry.encryptedKey, 'base64'),
              initiatorCiphertexts: entry.initiatorCiphertexts
                ? Buffer.from(entry.initiatorCiphertexts, 'base64')
                : null,
              issuedByServer: true
            }))
          })
        }

        await upsertMemberships(
          tx as unknown as MembershipBatchPrisma,
          convo.id,
          allUserIds.map((uid) => ({
            userId: uid,
            token: deliveryTokenMap[uid]!,
            ...(typeof mailboxTokenMap[uid] === 'string'
              ? { mailboxToken: mailboxTokenMap[uid] }
              : {}),
            tokenEpoch: convo.groupState?.groupEpoch ?? 0,
            verifiedByTarget: uid === creatorId
          }))
        )

        if (isGroup !== true) {
          await createMessageRequests(
            tx as unknown as MessageRequestDb,
            convo.id,
            allUserIds.filter((uid) => uid !== creatorId)
          )
        }
        return convo
      })
    } catch (dbError) {
      if (!creator?.isVerified) {
        await releaseDailyCounter(redisClient, sandboxKey, sandboxCount)
      }
      if (pairKey) {
        await releaseDailyCounter(redisClient, pairKey, pairCount)
      }
      throw dbError
    }

    const safeConversation = toConversation(
      hoistConvoKeys(newConversation as RawConversationData)
    ) as Conversation
    safeConversation.participants = []
    safeConversation.authSecret = authSecret

    await emitEventToUsers(
      allUserIds.filter((uid) => uid !== creatorId),
      'conversation:new',
      safeConversation
    )

    res.status(201).json({ ...safeConversation, unreadCount: 0 })
  } catch (error) {
    next(error)
  }
})

const MEMBERSHIP_TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/

router.get('/:id/membership-token', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const status = await membershipTokenEpoch(prisma as unknown as MembershipTokenEnrollDb, {
      userId: req.user.id,
      conversationId: req.params.id as string
    })
    if (!status) return res.status(404).json({ error: 'Conversation not found' })
    res.json(status)
  } catch (error) {
    next(error)
  }
})

router.post('/:id/membership-token', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const token = (req.body as { token?: unknown }).token
    if (typeof token !== 'string' || !MEMBERSHIP_TOKEN_SHAPE.test(token)) {
      return res.status(400).json({ error: 'INVALID_TOKEN_SHAPE' })
    }

    const { mailboxGrantToken: rawMailboxGrantToken, mailboxTagToken: rawMailboxTagToken } =
      req.body as { mailboxGrantToken?: unknown; mailboxTagToken?: unknown }
    const mailboxGrantToken =
      typeof rawMailboxGrantToken === 'string' && MEMBERSHIP_TOKEN_SHAPE.test(rawMailboxGrantToken)
        ? rawMailboxGrantToken
        : undefined
    const mailboxTagToken =
      typeof rawMailboxTagToken === 'string' && MEMBERSHIP_TOKEN_SHAPE.test(rawMailboxTagToken)
        ? rawMailboxTagToken
        : undefined
    const enrolled = await enrollMembershipToken(prisma as unknown as MembershipTokenEnrollDb, {
      userId: req.user.id,
      conversationId: req.params.id as string,
      token,
      ...(mailboxGrantToken ? { mailboxGrantToken } : {}),
      ...(mailboxTagToken ? { mailboxTagToken } : {})
    })
    if (!enrolled) return res.status(404).json({ error: 'Conversation not found' })
    if (enrolled.isGroup && !enrolled.verified) {
      return res.status(409).json({ error: 'GROUP_TOKEN_MANAGED_BY_METADATA' })
    }

    if (enrolled.mailboxGrantHash && enrolled.mailboxTagSeed) {
      await rememberMailboxGrantByHash(enrolled.mailboxGrantHash, enrolled.mailboxTagSeed)
    }

    res.json({ tokenEpoch: enrolled.tokenEpoch })
  } catch (error) {
    next(error)
  }
})

for (const decision of ['accept', 'decline'] as const) {
  router.post(`/:id/message-request/${decision}`, async (req, res, next) => {
    try {
      if (!req.user) throw new ApiError(401, 'Authentication required.')
      const conversationId = req.params.id as string
      const changed = await decideMessageRequest(
        prisma as unknown as MessageRequestDb & {
          userHiddenConversation: {
            updateMany(args: {
              where: { conversationId: string; userId: { in: string[] } }
              data: { verifiedByTarget: boolean }
            }): Promise<{ count: number }>
          }
        },
        { conversationId, userId: req.user.id, decision }
      )
      if (!changed) return res.status(404).json({ error: 'MESSAGE_REQUEST_NOT_FOUND' })
      res.json({ status: decision === 'accept' ? 'ACCEPTED' : 'DECLINED' })
    } catch (error) {
      next(error)
    }
  })
}

router.put(
  '/:id/details',
  zodValidate({ body: updateConversationDetailsBodySchema }),
  async (req, res, next) => {
    try {
      if (!req.user) throw new ApiError(401, 'Authentication required.')
      const { id } = req.params as { id: string }
      const { encryptedMetadata } = req.body

      const accessGate = await authorizeDetailsWrite(
        groupDb,
        id,
        req.headers as Record<string, unknown>
      )
      if (!accessGate.ok) return res.status(accessGate.status).json({ error: accessGate.error })

      const sanitizedMetadata = sanitizeGroupMetadataBlob(encryptedMetadata)
      const updatedConversation = await prisma.conversation.update({
        where: { id },
        data: { groupState: { update: { encryptedMetadata: sanitizedMetadata } } },
        include: { groupState: true }
      })
      const targetRecipients = req.body?.targetRecipients as string[] | undefined
      if (Array.isArray(targetRecipients) && targetRecipients.length > 0) {
        const allowed = await filterConversationMembers(prisma, id, targetRecipients)
        if (allowed.length > 0) {
          await emitEventToUsers(allowed, 'conversation:updated', {
            id: asConversationId(id),
            encryptedMetadata: updatedConversation.groupState?.encryptedMetadata ?? undefined
          })
        }
      }
      const safeConversation = toConversation(
        hoistConvoKeys(updatedConversation as RawConversationData)
      )
      safeConversation.participants = []
      res.json(safeConversation)
    } catch (error) {
      next(error)
    }
  }
)

const GROUP_INVITE_RATE_LIMIT = { limit: 10, windowSeconds: 60 } as const

router.post(
  '/:id/participants',
  zodValidate({ body: addParticipantsBodySchema }),
  async (req, res) => {
    const { id: conversationId } = req.params as { id: string }
    const { userIds, deliveryTokens } = req.body as {
      userIds: string[]
      deliveryTokens?: Record<string, string>
    }
    const requestedUserIds = Array.from(new Set(userIds))

    const memberGate = await authorizeMemberMutation(
      groupDb,
      conversationId,
      req.headers as Record<string, unknown>
    )
    if (!memberGate.ok) return res.status(memberGate.status).json({ error: memberGate.error })

    if (
      await blockedPairExists(prisma as unknown as BlockedUserDb, req.user!.id, requestedUserIds)
    ) {
      return res.status(403).json({ error: 'CONTACT_UNAVAILABLE' })
    }

    if (
      !(await consumeRestChatRateLimit(
        redisClient,
        hashGroupToken(extractHeader(req.headers['x-group-token'])),
        GROUP_INVITE_RATE_LIMIT.limit,
        GROUP_INVITE_RATE_LIMIT.windowSeconds,
        'group_invite'
      ))
    ) {
      return res.status(429).json({ error: 'RATE_LIMITED: too many invite calls' })
    }

    if (missingDeliveryTokens(requestedUserIds, deliveryTokens).length > 0) {
      return res.status(400).json({ error: 'DELIVERY_TOKEN_REQUIRED' })
    }
    const deliveryTokenMap = deliveryTokens!
    const currentConv = await prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { groupState: { select: { encryptedMetadata: true, groupEpoch: true } } }
    })
    const safeConv = toConversation({
      id: conversationId,
      groupState: { encryptedMetadata: currentConv?.groupState?.encryptedMetadata },
      createdAt: new Date(),
      updatedAt: new Date()
    } as unknown as HoistedConversation)
    safeConv.participants = []

    try {
      await prisma.$transaction(async (tx) => {
        // Row lock on the conversation serializes concurrent invites before the member count check.
        await tx.conversation.update({
          where: { id: conversationId },
          data: { updatedAt: new Date() }
        })
        const memberCount = await tx.userHiddenConversation.count({ where: { conversationId } })
        if (memberCount + requestedUserIds.length > MAX_CONVERSATION_PARTICIPANTS) {
          throw new ApiError(400, 'GROUP_FULL')
        }
        await upsertMemberships(
          tx as unknown as MembershipBatchPrisma,
          conversationId,
          requestedUserIds.map((uid) => ({
            userId: uid,
            token: deliveryTokenMap[uid]!,
            tokenEpoch: currentConv?.groupState?.groupEpoch ?? 0
          })),
          { createOnly: true }
        )
      })
    } catch (error) {
      if (error instanceof ApiError) throw error
      console.error('[OpaqueMailbox] Failed to write participant memberships:', error)
      throw new ApiError(503, 'PARTICIPANT_MEMBERSHIP_UNAVAILABLE')
    }

    const devices = await prisma.device.findMany({
      where: { userId: { in: requestedUserIds } },
      select: { userId: true, signingKeyV2: true }
    })
    const claimTagsByUser = new Map<string, string[]>()
    for (const device of devices) {
      const claimTag = deriveGroupInviteClaimTag(device.signingKeyV2)
      const tags = claimTagsByUser.get(device.userId) ?? []
      if (!tags.includes(claimTag)) tags.push(claimTag)
      claimTagsByUser.set(device.userId, tags)
    }

    for (const uid of requestedUserIds) {
      const deliveryToken = deliveryTokenMap[uid]
      if (!deliveryToken) continue
      const claimTags = claimTagsByUser.get(uid) ?? []
      if (claimTags.length === 0) {
        console.warn('[OpaqueMailbox] Invitee has no device key for invite bootstrap')
      }
      for (const claimTag of claimTags) {
        try {
          await storeGroupInviteBootstrap(redisClient as unknown as GroupInviteRedis, {
            claimTag,
            conversationId,
            deliveryToken
          })
        } catch (bootstrapError) {
          console.warn('[OpaqueMailbox] Failed to store invite bootstrap:', bootstrapError)
        }
      }
    }

    await emitEventToUsers(requestedUserIds, 'conversation:new', safeConv)

    const addRecipients = req.body?.targetRecipients as string[] | undefined
    if (Array.isArray(addRecipients) && addRecipients.length > 0) {
      const allowedRecipients = await filterConversationMembers(
        prisma,
        conversationId,
        addRecipients
      )
      if (allowedRecipients.length > 0) {
        await emitEventToUsers(allowedRecipients, 'group:participants_changed', {
          conversationId: asConversationId(conversationId)
        })
      }
    }
    res.status(201).json([])
  }
)

router.delete(
  '/:id/participants/:userId',
  zodValidate({ body: removeParticipantBodySchema }),
  async (req, res) => {
    const { id: conversationId, userId } = req.params as { id: string; userId: string }

    const kickGate = await authorizeMemberRemoval(
      groupDb,
      conversationId,
      req.headers as Record<string, unknown>
    )
    if (!kickGate.ok) return res.status(kickGate.status).json({ error: kickGate.error })

    const removeRecipients = req.body?.targetRecipients as string[] | undefined
    const rotated = await prisma.$transaction(async (tx) => {
      const next = await rotateGroupToken(tx as unknown as GroupTokenDb, conversationId)
      await deleteMembership(tx as unknown as MembershipPrisma, { userId, conversationId })
      return next
    })
    if (Array.isArray(removeRecipients) && removeRecipients.length > 0) {
      const allowedRecipients = await filterConversationMembers(
        prisma,
        conversationId,
        removeRecipients
      )
      if (allowedRecipients.length > 0) {
        await emitEventToUsers(allowedRecipients, 'conversation:participant_removed', {
          conversationId: asConversationId(conversationId),
          userId: asUserId(userId)
        })
        await emitEventToUsers(allowedRecipients, 'group:participants_changed', {
          conversationId: asConversationId(conversationId)
        })
      }
    }
    await emitEventToUser(userId, 'conversation:deleted', {
      id: asConversationId(conversationId),
      reason: 'removed'
    })
    res.json({
      authSecret: rotated.token,
      epoch: rotated.epoch,
      expiresAt: rotated.expiresAt.toISOString()
    })
  }
)

router.delete(
  '/:id/leave',
  zodValidate({ body: removeParticipantBodySchema }),
  async (req, res) => {
    const { id: conversationId } = req.params as { id: string }
    const userId = req.user!.id

    const leaveGate = await authorizeMemberLeave(
      groupDb,
      conversationId,
      req.headers as Record<string, unknown>,
      userId
    )
    if (!leaveGate.ok) return res.status(leaveGate.status).json({ error: leaveGate.error })

    const leaveRecipients = req.body?.targetRecipients as string[] | undefined
    await removeMembershipAndNotify(
      prisma as unknown as MembershipPrisma,
      { userId, conversationId },
      async () => {
        if (Array.isArray(leaveRecipients) && leaveRecipients.length > 0) {
          const allowedRecipients = await filterConversationMembers(
            prisma,
            conversationId,
            leaveRecipients
          )
          if (allowedRecipients.length > 0) {
            await emitEventToUsers(allowedRecipients, 'conversation:participant_removed', {
              conversationId: asConversationId(conversationId),
              userId: asUserId(userId)
            })
            await emitEventToUsers(allowedRecipients, 'group:participants_changed', {
              conversationId: asConversationId(conversationId)
            })
          }
        }
      }
    )
    res.status(204).end()
  }
)

router.delete('/:id/group', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const { id } = req.params

    const purgeGate = await authorizeGroupPurge(groupDb, id, req.headers as Record<string, unknown>)
    if (!purgeGate.ok) return res.status(purgeGate.status).json({ error: purgeGate.error })

    await purgeGroupConversation(id)
    res.status(204).end()
  } catch (error) {
    next(error)
  }
})

router.delete('/:id', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const { id } = req.params
    const userId = req.user.id

    await emitEventToUser(userId, 'conversation:deleted', {
      id: asConversationId(id),
      reason: 'hidden'
    })
    res.status(204).send()
  } catch (error) {
    next(error)
  }
})

router.post('/:id/key-rotation', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const { id } = req.params

    const rotateGate = await authorizeKeyRotation(
      groupDb,
      id,
      req.headers as Record<string, unknown>
    )
    if (!rotateGate.ok) return res.status(rotateGate.status).json({ error: rotateGate.error })

    const updatedConversation = await prisma.conversation.update({
      where: { id },
      data: { updatedAt: new Date() }
    })

    const safeConv = toConversation(hoistConvoKeys(updatedConversation as RawConversationData))
    safeConv.participants = []
    res.json({
      success: true,
      message: 'Key rotation recorded successfully',
      conversation: safeConv
    })
  } catch (error) {
    next(error)
  }
})

export default router
