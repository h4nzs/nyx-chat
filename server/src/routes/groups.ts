// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../lib/prisma.js'
import { redisClient } from '../lib/redis.js'
import { zodValidate } from '../utils/validate.js'
import { hoistConvoKeys, toConversation, type RawConversationData } from '../utils/mappers.js'
import { requireAdminCapability, type AdminCapabilityDb } from '../utils/adminCapability.js'
import {
  evaluateMemberToken,
  groupTokenMatches,
  hashGroupToken,
  isOpaqueToken,
  refreshMemberToken,
  rotateGroupToken,
  type GroupTokenDb
} from '../utils/groupTokens.js'
import { resolveSyncMemberships, MAX_SYNC_TOKENS, type SyncDb } from '../utils/groupSync.js'
import { evaluateSyncProofs } from '../utils/syncProofs.js'
import { createCheckRateLimit } from '../utils/redisResilience.js'
import { incCounter, GROUP_SYNC, PRIVACY_PASS } from '../utils/metrics.js'
import {
  MAILBOX_MAX_ITEMS_PER_PULL,
  parseMailboxCursor,
  postMailboxItems,
  pullMailboxItems,
  validateMailboxItems,
  type MailboxDb
} from '../utils/groupMailbox.js'
import {
  PP_ISSUE_LIMIT,
  PP_MAX_ISSUE_PER_REQUEST,
  PP_SUITE,
  ppIssueCommitments,
  ppIssueSendCommitments,
  ppRedeemToken
} from '../utils/privacyPass.js'

const router: Router = Router()

const groupDb = prisma as unknown as GroupTokenDb
const syncDb = prisma as unknown as SyncDb
const adminDb = prisma as unknown as AdminCapabilityDb

const checkRateLimit = createCheckRateLimit(redisClient)

const SYNC_RATE = { limit: 120, windowSeconds: 60 } as const
const REFRESH_RATE = { limit: 10, windowSeconds: 60 } as const

const tokenSchema = z.string().refine(isOpaqueToken, 'invalid token')
const ppValueSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'invalid privacy pass value')

const syncBodySchema = z.object({
  tokens: z.array(tokenSchema).max(MAX_SYNC_TOKENS),
  ids: z.array(z.string()).max(200).optional(),
  proofs: z.array(ppValueSchema).max(20).optional()
})

const refreshBodySchema = z.object({ token: tokenSchema })

const mailboxPostBodySchema = z.object({
  token: tokenSchema,
  items: z
    .array(
      z.object({
        kind: z.string().min(1).max(32),
        tag: z.string().min(1).max(64).optional(),
        payload: z.string().min(1).max(12000)
      })
    )
    .min(1)
    .max(32)
})

const mailboxPullBodySchema = z.object({
  token: tokenSchema,
  cursor: z.string().min(1).max(96).optional(),
  limit: z.number().int().min(1).max(MAILBOX_MAX_ITEMS_PER_PULL).optional()
})

const ppIssueBodySchema = z.object({
  groupToken: tokenSchema.optional(),
  memberToken: tokenSchema,
  commitments: z.array(ppValueSchema).min(1).max(PP_MAX_ISSUE_PER_REQUEST),
  scope: z.enum(['sync', 'send']).optional()
})

const ppRedeemBodySchema = z.object({
  conversationId: z.string().min(1).max(64),
  tokens: z.array(ppValueSchema).min(1).max(20)
})
const membershipBodySchema = z.object({ token: tokenSchema })

function credentialGroupTokenValid(
  groupState: { authSecret?: string | null; groupTokenExpiresAt?: Date | null } | null | undefined,
  presented: string
): boolean {
  if (!groupTokenMatches(groupState?.authSecret ?? null, presented)) return false
  const expiresAt = groupState?.groupTokenExpiresAt
    ? new Date(groupState.groupTokenExpiresAt).getTime()
    : null
  if (expiresAt !== null && expiresAt <= Date.now()) return false
  return true
}

async function tokenBucketAllows(
  token: string,
  bucket: string,
  limit: number,
  windowSeconds: number
): Promise<boolean> {
  return checkRateLimit(hashGroupToken(token), bucket, limit, windowSeconds)
}

router.post('/sync', zodValidate({ body: syncBodySchema }), async (req, res, next) => {
  try {
    const { tokens, proofs } = req.body as z.infer<typeof syncBodySchema>

    for (const token of tokens) {
      if (
        !(await tokenBucketAllows(token, 'group_sync', SYNC_RATE.limit, SYNC_RATE.windowSeconds))
      ) {
        incCounter(GROUP_SYNC, { result: 'rate_limited' })
        return res.status(429).json({ error: 'RATE_LIMITED' })
      }
    }

    const resolution = await resolveSyncMemberships(syncDb, tokens)
    incCounter(GROUP_SYNC, { result: resolution.stale > 0 ? 'stale' : 'ok' })

    const requiredProof = process.env.PP_SYNC_REQUIRED === '1'
    const submittedProofs = proofs ?? []
    if (submittedProofs.length > 0 || requiredProof) {
      const decision = await evaluateSyncProofs({
        proofs: submittedProofs,
        conversationIds: resolution.memberships.map((membership) => membership.conversationId),
        required: requiredProof,
        redeem: (conversationId, proof) => ppRedeemToken(redisClient, conversationId, proof)
      })
      incCounter(PRIVACY_PASS, {
        route: 'sync',
        result: decision.accepted > 0 ? 'ok' : decision.ok ? 'skipped' : 'denied'
      })
      if (!decision.ok) return res.status(403).json({ error: 'PP_PROOF_REQUIRED' })
    }

    const conversations = resolution.conversations.map((conversation) => {
      const safe = toConversation(hoistConvoKeys(conversation as unknown as RawConversationData))
      safe.participants = []
      return safe
    })

    res.json({
      conversations,
      memberships: resolution.memberships.map((membership) => ({
        index: membership.index,
        status: membership.status,
        conversationId: membership.conversationId,
        epoch: membership.epoch,
        expiresAt: membership.expiresAt.toISOString()
      })),
      unknown: resolution.unknown,
      truncated: resolution.truncated
    })
  } catch (error) {
    next(error)
  }
})

router.post('/token/refresh', zodValidate({ body: refreshBodySchema }), async (req, res, next) => {
  try {
    const { token } = req.body as z.infer<typeof refreshBodySchema>

    if (
      !(await tokenBucketAllows(
        token,
        'group_token_refresh',
        REFRESH_RATE.limit,
        REFRESH_RATE.windowSeconds
      ))
    ) {
      return res.status(429).json({ error: 'RATE_LIMITED' })
    }

    const tokenHash = hashGroupToken(token)
    const row = await groupDb.userHiddenConversation.findUnique({
      where: { tokenHash },
      select: { id: true, conversationId: true, tokenEpoch: true, expiresAt: true }
    })
    if (!row) return res.status(404).json({ error: 'TOKEN_UNKNOWN' })

    const conversation = await groupDb.conversation.findUnique({
      where: { id: row.conversationId },
      select: { id: true, groupState: { select: { groupEpoch: true } } }
    })
    if (!conversation) return res.status(404).json({ error: 'TOKEN_UNKNOWN' })

    const status = evaluateMemberToken(row, conversation.groupState?.groupEpoch ?? 0)
    if (status === 'stale') return res.status(410).json({ error: 'TOKEN_STALE' })

    const { expiresAt } = await refreshMemberToken(groupDb, row.id)
    incCounter(GROUP_SYNC, { result: 'refreshed' })
    res.json({
      expiresAt: expiresAt.toISOString(),
      epoch: conversation.groupState?.groupEpoch ?? 0
    })
  } catch (error) {
    next(error)
  }
})

router.post('/pp/issue', zodValidate({ body: ppIssueBodySchema }), async (req, res, next) => {
  try {
    const { groupToken, memberToken, commitments, scope } = req.body as z.infer<
      typeof ppIssueBodySchema
    >

    if (
      !(await tokenBucketAllows(
        memberToken,
        'pp_issue',
        PP_ISSUE_LIMIT.limit,
        PP_ISSUE_LIMIT.windowSeconds
      ))
    ) {
      incCounter(PRIVACY_PASS, { route: 'issue', result: 'rate_limited' })
      return res.status(429).json({ error: 'RATE_LIMITED' })
    }

    const row = await groupDb.userHiddenConversation.findUnique({
      where: { tokenHash: hashGroupToken(memberToken) },
      select: { id: true, conversationId: true, tokenEpoch: true, expiresAt: true }
    })
    if (!row) return res.status(404).json({ error: 'TOKEN_UNKNOWN' })

    const conversation = await groupDb.conversation.findUnique({
      where: { id: row.conversationId },
      select: {
        id: true,
        groupState: { select: { authSecret: true, groupEpoch: true, groupTokenExpiresAt: true } }
      }
    })
    if (!conversation) return res.status(404).json({ error: 'TOKEN_UNKNOWN' })
    const epoch = conversation.groupState?.groupEpoch ?? 0
    if (evaluateMemberToken(row, epoch) === 'stale') {
      return res.status(410).json({ error: 'TOKEN_STALE' })
    }
    // 1:1 conversations have no groupState, so the enrolled member token alone authorizes issuance.
    if (
      conversation.groupState &&
      (!groupToken || !credentialGroupTokenValid(conversation.groupState, groupToken))
    ) {
      incCounter(PRIVACY_PASS, { route: 'issue', result: 'denied' })
      return res.status(403).json({ error: 'GROUP_AUTH_REQUIRED' })
    }

    const accepted =
      scope === 'send'
        ? await ppIssueSendCommitments(redisClient, row.conversationId, epoch, commitments)
        : await ppIssueCommitments(redisClient, row.conversationId, commitments)
    if (accepted !== commitments.length) {
      incCounter(PRIVACY_PASS, { route: 'issue', result: 'denied' })
      return res.status(409).json({ error: 'PP_ISSUE_REJECTED', accepted })
    }
    incCounter(PRIVACY_PASS, { route: 'issue', result: 'ok' })
    res.json({ accepted, suite: PP_SUITE })
  } catch (error) {
    next(error)
  }
})

router.post('/pp/redeem', zodValidate({ body: ppRedeemBodySchema }), async (req, res, next) => {
  try {
    const { conversationId, tokens } = req.body as z.infer<typeof ppRedeemBodySchema>
    let accepted = 0
    let spent = 0
    let invalid = 0

    for (const token of tokens) {
      const result = await ppRedeemToken(redisClient, conversationId, token)
      if (result === 'ok') accepted += 1
      else if (result === 'spent') spent += 1
      else invalid += 1
    }

    incCounter(PRIVACY_PASS, {
      route: 'redeem',
      result: invalid > 0 ? 'invalid' : spent > 0 ? 'spent' : 'ok'
    })
    if (accepted === 0) return res.status(403).json({ error: 'PP_TOKEN_REJECTED', spent, invalid })
    res.json({ accepted, spent, invalid })
  } catch (error) {
    next(error)
  }
})

router.post(
  '/:id/mailbox',
  zodValidate({ body: mailboxPostBodySchema }),
  async (req, res, next) => {
    try {
      const conversationId = String(req.params.id)
      const { token, items } = req.body as z.infer<typeof mailboxPostBodySchema>

      if (!(await tokenBucketAllows(token, 'group_mailbox_post', 30, 60))) {
        incCounter(GROUP_SYNC, { result: 'rate_limited' })
        return res.status(429).json({ error: 'RATE_LIMITED' })
      }

      const conversation = await groupDb.conversation.findUnique({
        where: { id: conversationId },
        select: {
          id: true,
          groupState: { select: { authSecret: true, groupEpoch: true, groupTokenExpiresAt: true } }
        }
      })
      if (!conversation) return res.status(404).json({ error: 'Not found' })
      if (!credentialGroupTokenValid(conversation.groupState, token)) {
        return res.status(403).json({ error: 'GROUP_AUTH_REQUIRED' })
      }

      const validated = validateMailboxItems(items)
      if (!validated.ok)
        return res.status(400).json({ error: 'MAILBOX_REJECTED', reason: validated.reason })

      const written = await postMailboxItems(prisma as unknown as MailboxDb, {
        conversationId,
        epoch: conversation.groupState?.groupEpoch ?? 0,
        items: validated.items
      })
      incCounter(GROUP_SYNC, { result: 'mailbox_post' })
      res.status(201).json({ written, epoch: conversation.groupState?.groupEpoch ?? 0 })
    } catch (error) {
      next(error)
    }
  }
)

router.post(
  '/:id/mailbox/pull',
  zodValidate({ body: mailboxPullBodySchema }),
  async (req, res, next) => {
    try {
      const conversationId = String(req.params.id)
      const { token, cursor: rawCursor, limit } = req.body as z.infer<typeof mailboxPullBodySchema>
      const cursor = rawCursor ? parseMailboxCursor(rawCursor) : undefined
      if (cursor === null) return res.status(400).json({ error: 'INVALID_CURSOR' })

      if (!(await tokenBucketAllows(token, 'group_mailbox_pull', 120, 60))) {
        return res.status(429).json({ error: 'RATE_LIMITED' })
      }

      const conversation = await groupDb.conversation.findUnique({
        where: { id: conversationId },
        select: {
          id: true,
          groupState: { select: { authSecret: true, groupEpoch: true, groupTokenExpiresAt: true } }
        }
      })
      if (!conversation) return res.status(404).json({ error: 'Not found' })
      if (!credentialGroupTokenValid(conversation.groupState, token)) {
        const member = await groupDb.userHiddenConversation.findUnique({
          where: { tokenHash: hashGroupToken(token) },
          select: { conversationId: true, tokenEpoch: true, expiresAt: true }
        })
        if (!member || member.conversationId !== conversationId) {
          return res.status(403).json({ error: 'GROUP_AUTH_REQUIRED' })
        }
        if (evaluateMemberToken(member, conversation.groupState?.groupEpoch ?? 0) === 'stale') {
          return res.status(403).json({ error: 'GROUP_AUTH_REQUIRED' })
        }
      }

      const page = await pullMailboxItems(prisma as unknown as MailboxDb, {
        conversationId,
        epoch: conversation.groupState?.groupEpoch ?? 0,
        cursor,
        limit
      })
      incCounter(GROUP_SYNC, { result: 'mailbox_pull' })
      res.json({
        epoch: conversation.groupState?.groupEpoch ?? 0,
        items: page.items.map((item) => ({
          id: item.id,
          kind: item.kind,
          tag: item.tag ?? undefined,
          payload: item.payload,
          createdAt: new Date(item.createdAt).toISOString()
        })),
        nextCursor: page.nextCursor,
        truncated: page.truncated
      })
    } catch (error) {
      next(error)
    }
  }
)

router.get('/:id/epoch', async (req, res, next) => {
  try {
    const conversationId = String(req.params.id)
    const gate = await requireAdminCapability(
      adminDb,
      conversationId,
      req.headers as Record<string, unknown>
    )
    if (!gate.ok) return res.status(gate.status).json({ error: gate.error })

    const conversation = await groupDb.conversation.findUnique({
      where: { id: conversationId },
      select: {
        id: true,
        groupState: { select: { groupEpoch: true, epochRotatedAt: true } },
        createdAt: true,
        messageSeq: true
      }
    })
    if (!conversation) return res.status(404).json({ error: 'Not found' })

    res.json({
      epoch: conversation.groupState?.groupEpoch ?? 0,
      rotatedAt: conversation.groupState?.epochRotatedAt
        ? conversation.groupState.epochRotatedAt.toISOString()
        : null,
      createdAt: conversation.createdAt ? conversation.createdAt.toISOString() : null,
      messageSeq: conversation.messageSeq ?? 0
    })
  } catch (error) {
    next(error)
  }
})

router.post('/:id/epoch', async (req, res, next) => {
  try {
    const conversationId = String(req.params.id)
    const gate = await requireAdminCapability(
      adminDb,
      conversationId,
      req.headers as Record<string, unknown>
    )
    if (!gate.ok) return res.status(gate.status).json({ error: gate.error })

    const rotated = await prisma.$transaction((tx) =>
      rotateGroupToken(tx as unknown as GroupTokenDb, conversationId)
    )
    incCounter(GROUP_SYNC, { result: 'epoch_rotated' })
    res.json({
      token: rotated.token,
      epoch: rotated.epoch,
      expiresAt: rotated.expiresAt.toISOString()
    })
  } catch (error) {
    next(error)
  }
})

router.delete(
  '/:id/membership',
  zodValidate({ body: membershipBodySchema }),
  async (req, res, next) => {
    try {
      const conversationId = req.params.id
      const { token } = req.body as z.infer<typeof membershipBodySchema>
      const tokenHash = hashGroupToken(token)

      const row = await groupDb.userHiddenConversation.findUnique({
        where: { tokenHash },
        select: { id: true, conversationId: true, tokenEpoch: true, expiresAt: true }
      })
      if (!row || row.conversationId !== conversationId) {
        return res.status(404).json({ error: 'TOKEN_UNKNOWN' })
      }

      const conversation = await groupDb.conversation.findUnique({
        where: { id: row.conversationId },
        select: { id: true, groupState: { select: { groupEpoch: true } } }
      })
      if (!conversation) return res.status(404).json({ error: 'TOKEN_UNKNOWN' })
      if (evaluateMemberToken(row, conversation.groupState?.groupEpoch ?? 0) === 'stale') {
        return res.status(410).json({ error: 'TOKEN_STALE' })
      }

      await groupDb.userHiddenConversation.delete({ where: { id: row.id } })
      incCounter(GROUP_SYNC, { result: 'membership_revoked' })
      res.status(204).end()
    } catch (error) {
      next(error)
    }
  }
)

export default router
