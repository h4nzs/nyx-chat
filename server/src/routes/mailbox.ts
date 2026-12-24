// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Opaque sealed-sender mailbox (docs/45 8C). No JWT, cookie, conversation id
// or account id is accepted here; tags/handles and the NYX-SS1 payload travel
// in the body, and the route is reachable through OHTTP.

import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../lib/prisma.js'
import { redisClient } from '../lib/redis.js'
import { zodValidate } from '../utils/validate.js'
import { createCheckRateLimit } from '../utils/redisResilience.js'
import { env } from '../config.js'
import { hashGroupToken } from '../utils/groupTokens.js'
import { incCounter, GROUP_SYNC, PRIVACY_PASS } from '../utils/metrics.js'
import { deliverMailboxWakeups, type MailboxPushDb } from '../utils/mailboxPush.js'
import {
  MAILBOX_MAX_ITEMS_PER_POST,
  MAILBOX_MAX_TAGS_PER_PULL,
  MAILBOX_POST_DAILY_QUOTA,
  isMailboxTag,
  normalizeMailboxRow,
  parseMailboxAfter,
  postMailboxItems,
  pullMailboxItems,
  validateMailboxPostItems,
  validateMailboxPullTags,
  type MailboxDb
} from '../utils/mailbox.js'
import {
  ppCheckHandleSendToken,
  ppRedeemHandleSendToken,
  resolveMailboxSendEpoch
} from '../utils/privacyPass.js'
import { validateMailboxCredentials, type MailboxValidationDb } from '../utils/mailboxCredential.js'

const router: Router = Router()
const credentialDb = prisma as unknown as MailboxValidationDb
const checkRateLimit = createCheckRateLimit(redisClient)

const MAILBOX_POST_RATE = { limit: 30, windowSeconds: 60 } as const
const MAILBOX_PULL_RATE = { limit: 120, windowSeconds: 60 } as const
const MAILBOX_IDEM_TTL_SECONDS = 24 * 60 * 60

const tagSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'invalid tag')
const ppProofSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'invalid privacy pass proof')
const mailboxPostBodySchema = z
  .object({
    items: z
      .array(
        z
          .object({
            recipientTag: tagSchema,
            kind: z.string().min(1).max(32),
            payload: z.string().min(1).max(300_000)
          })
          .strict()
      )
      .max(MAILBOX_MAX_ITEMS_PER_POST),
    ppProof: ppProofSchema.optional(),
    ppTag: tagSchema.optional(),
    ppEpoch: z.number().int().min(0).max(100_000_000).optional(),
    idempotencyKey: z.string().min(16).max(128).optional()
  })
  .strict()

const credentialTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'invalid credential')
const mailboxPullBodySchema = z
  .object({
    tags: z.array(z.string().max(64)).max(MAILBOX_MAX_TAGS_PER_PULL),
    credentials: z
      .array(
        z
          .object({
            tag: tagSchema,
            credential: credentialTokenSchema,
            grantToken: credentialTokenSchema
          })
          .strict()
      )
      .min(1)
      .max(MAILBOX_MAX_TAGS_PER_PULL),
    after: z.union([z.string().max(64), z.number().int().min(0)]).optional(),
    limit: z.number().int().min(1).max(1000).optional()
  })
  .strict()

async function tagRateAllows(
  tags: readonly string[],
  event: string,
  limit: number,
  windowSeconds: number
): Promise<boolean> {
  for (const tag of tags) {
    if (!(await checkRateLimit(hashGroupToken(tag), event, limit, windowSeconds))) return false
  }
  return true
}

function idempotencyKey(recipientTag: string, key: string): string {
  return `nyx:mailbox:idem:${hashGroupToken(recipientTag)}:${hashGroupToken(key)}`
}

async function isIdempotentReplay(tags: readonly string[], key: string): Promise<boolean> {
  for (const tag of tags) {
    const existing = await redisClient.get(idempotencyKey(tag, key)).catch(() => null)
    if (!existing) return false
  }
  return true
}

async function rememberIdempotency(tags: readonly string[], key: string): Promise<void> {
  for (const tag of tags) {
    await redisClient
      .set(idempotencyKey(tag, key), '1', { EX: MAILBOX_IDEM_TTL_SECONDS })
      .catch(() => {})
  }
}

router.post('/post', zodValidate({ body: mailboxPostBodySchema }), async (req, res, next) => {
  try {
    const {
      items,
      ppProof,
      ppTag,
      ppEpoch,
      idempotencyKey: idemKey
    } = req.body as z.infer<typeof mailboxPostBodySchema>
    const now = new Date()

    const validated = validateMailboxPostItems(items, now)
    if (!validated.ok) {
      incCounter(GROUP_SYNC, { result: 'mailbox_rejected' })
      return res.status(400).json({ error: 'MAILBOX_REJECTED', reason: validated.reason })
    }
    const uniqueTags = [...new Set(validated.items.map((item) => item.recipientTag))]

    if (idemKey && (await isIdempotentReplay(uniqueTags, idemKey))) {
      res.json({ written: 0, duplicate: true })
      return
    }

    // 8F: sealed send always needs a Privacy Pass proof scoped to a rotated
    // handle + daily epoch (default: first item's recipient tag). Reject a
    // missing proof before any per-tag counter moves, or a caller without a
    // proof can burn a victim tag's quota.
    if (!ppProof) return res.status(403).json({ error: 'PP_PROOF_REQUIRED' })
    const scopeTag = ppTag ?? uniqueTags[0]
    if (!scopeTag || !isMailboxTag(scopeTag)) {
      incCounter(PRIVACY_PASS, { route: 'mailbox', result: 'denied' })
      return res.status(403).json({ error: 'PP_PROOF_REJECTED' })
    }
    const resolvedEpoch = resolveMailboxSendEpoch(now.getTime(), ppEpoch)
    if (!resolvedEpoch.ok) {
      incCounter(PRIVACY_PASS, { route: 'mailbox', result: 'denied' })
      return res.status(400).json({ error: resolvedEpoch.error })
    }
    const outcome = await ppCheckHandleSendToken(
      redisClient,
      scopeTag,
      resolvedEpoch.epoch,
      ppProof
    )
    if (outcome !== 'ok') {
      incCounter(PRIVACY_PASS, {
        route: 'mailbox',
        result: outcome === 'spent' ? 'spent' : 'denied'
      })
      return res
        .status(403)
        .json({ error: outcome === 'spent' ? 'PP_PROOF_SPENT' : 'PP_PROOF_REJECTED' })
    }

    if (
      !(await tagRateAllows(
        uniqueTags,
        'mailbox_post',
        MAILBOX_POST_RATE.limit,
        MAILBOX_POST_RATE.windowSeconds
      ))
    ) {
      incCounter(GROUP_SYNC, { result: 'rate_limited' })
      return res.status(429).json({ error: 'RATE_LIMITED' })
    }

    if (
      !(await tagRateAllows(
        uniqueTags,
        'mailbox_post_daily',
        MAILBOX_POST_DAILY_QUOTA.limit,
        MAILBOX_POST_DAILY_QUOTA.windowSeconds
      ))
    ) {
      incCounter(GROUP_SYNC, { result: 'rate_limited' })
      return res.status(429).json({ error: 'RATE_LIMITED' })
    }

    const redeemed = await ppRedeemHandleSendToken(
      redisClient,
      scopeTag,
      resolvedEpoch.epoch,
      ppProof
    )
    incCounter(PRIVACY_PASS, {
      route: 'mailbox',
      result: redeemed === 'ok' ? 'ok' : redeemed === 'spent' ? 'spent' : 'denied'
    })
    if (redeemed !== 'ok') {
      return res
        .status(403)
        .json({ error: redeemed === 'spent' ? 'PP_PROOF_SPENT' : 'PP_PROOF_REJECTED' })
    }

    const written = await postMailboxItems(prisma as unknown as MailboxDb, {
      items: validated.items,
      now
    })
    if (idemKey) await rememberIdempotency(uniqueTags, idemKey)
    if (env.mailboxPushWakeupEnabled) {
      void deliverMailboxWakeups(prisma as unknown as MailboxPushDb, uniqueTags).catch(() => {})
    }
    incCounter(GROUP_SYNC, { result: 'mailbox_post' })
    res.status(201).json({ written })
  } catch (error) {
    next(error)
  }
})

router.post('/pull', zodValidate({ body: mailboxPullBodySchema }), async (req, res, next) => {
  try {
    const {
      tags: rawTags,
      credentials,
      after: rawAfter,
      limit
    } = req.body as z.infer<typeof mailboxPullBodySchema>
    const validatedTags = validateMailboxPullTags(rawTags)
    if (!validatedTags.ok) {
      return res.status(400).json({ error: 'MAILBOX_REJECTED', reason: validatedTags.reason })
    }
    const credentialCheck = await validateMailboxCredentials(credentialDb, {
      tags: validatedTags.tags,
      credentials,
      now: new Date()
    })
    if (!credentialCheck.ok) {
      return res.status(403).json({
        error:
          credentialCheck.reason === 'missing_credentials'
            ? 'MAILBOX_CREDENTIAL_REQUIRED'
            : 'MAILBOX_CREDENTIAL_REJECTED'
      })
    }
    const after = rawAfter === undefined ? null : parseMailboxAfter(rawAfter)
    if (rawAfter !== undefined && after === null) {
      return res.status(400).json({ error: 'INVALID_CURSOR' })
    }

    if (
      !(await tagRateAllows(
        validatedTags.tags,
        'mailbox_pull',
        MAILBOX_PULL_RATE.limit,
        MAILBOX_PULL_RATE.windowSeconds
      ))
    ) {
      incCounter(GROUP_SYNC, { result: 'rate_limited' })
      return res.status(429).json({ error: 'RATE_LIMITED' })
    }

    const page = await pullMailboxItems(prisma as unknown as MailboxDb, {
      tags: validatedTags.tags,
      after,
      limit,
      now: new Date()
    })
    incCounter(GROUP_SYNC, { result: 'mailbox_pull' })
    res.json({
      items: page.items.map(normalizeMailboxRow),
      nextCursor: page.nextCursor,
      truncated: page.truncated
    })
  } catch (error) {
    next(error)
  }
})

export default router
