// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Opaque mailbox delivery capability issuance, renewal and push binding (docs/45 8D/8E).
// These routes accept only opaque grant tokens; they never resolve an account or member token.

import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../lib/prisma.js'
import { redisClient } from '../lib/redis.js'
import { zodValidate } from '../utils/validate.js'
import { createCheckRateLimit } from '../utils/redisResilience.js'
import { hashGroupToken, isOpaqueToken } from '../utils/groupTokens.js'
import { sealAtRest } from '../utils/atRestSecrets.js'
import { isAllowedPushEndpoint } from '../utils/pushEndpoint.js'
import {
  hashMailboxCredentialToken,
  hashMailboxGrantForGrantToken,
  isMailboxCredentialToken,
  issueMailboxCredential,
  issueMailboxGrantByHash,
  resolveMailboxGrant,
  validateMailboxCredentials,
  type MailboxGrantDb,
  type MailboxValidationDb
} from '../utils/mailboxCredential.js'

const router: Router = Router()
const checkRateLimit = createCheckRateLimit(redisClient)

const tagSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'invalid tag')
const tokenSchema = z.string().refine(isOpaqueToken, 'invalid token')
const credentialTokenSchema = z
  .string()
  .refine(isMailboxCredentialToken, 'invalid mailbox credential')
const pushSubscriptionSchema = z
  .object({
    endpoint: z.string().url().max(2048),
    p256dh: z.string().min(1).max(512),
    auth: z.string().min(1).max(512)
  })
  .strict()

const mailboxGrantBodySchema = z.object({ grantToken: tokenSchema }).strict()
const mailboxCredentialBodySchema = z
  .object({
    grantToken: tokenSchema,
    tag: tagSchema,
    pushSubscription: pushSubscriptionSchema.optional()
  })
  .strict()

const mailboxPushBodySchema = z
  .object({
    tag: tagSchema,
    credential: credentialTokenSchema,
    subscription: pushSubscriptionSchema.nullable()
  })
  .strict()

const credentialDb = prisma as unknown as MailboxValidationDb & MailboxGrantDb

router.post('/grant', zodValidate({ body: mailboxGrantBodySchema }), async (req, res, next) => {
  try {
    const { grantToken } = req.body as z.infer<typeof mailboxGrantBodySchema>
    if (!(await checkRateLimit(hashGroupToken(grantToken), 'mailbox_grant', 30, 60 * 60))) {
      return res.status(429).json({ error: 'RATE_LIMITED' })
    }
    const tokenHash = hashMailboxGrantForGrantToken(grantToken)
    const membership = await prisma.userHiddenConversation.findUnique({
      where: { mailboxGrantHash: tokenHash },
      select: { expiresAt: true, mailboxTagSeed: true }
    })
    if (
      !membership ||
      membership.expiresAt.getTime() <= Date.now() ||
      typeof membership.mailboxTagSeed !== 'string'
    ) {
      return res.status(404).json({ error: 'TOKEN_UNKNOWN' })
    }
    const issued = await issueMailboxGrantByHash(credentialDb as unknown as MailboxGrantDb, {
      tokenHash,
      tagSeed: membership.mailboxTagSeed
    })
    res.status(201).json({ expiresAt: issued.expiresAt.toISOString() })
  } catch (error) {
    next(error)
  }
})

router.post(
  '/credential',
  zodValidate({ body: mailboxCredentialBodySchema }),
  async (req, res, next) => {
    try {
      const { grantToken, tag, pushSubscription } = req.body as z.infer<
        typeof mailboxCredentialBodySchema
      >
      // Limit by the secret grant token before validation; a shared group member
      // knows every tag and must not be able to burn another member's bucket.
      if (!(await checkRateLimit(hashGroupToken(grantToken), 'mailbox_credential', 30, 60 * 60))) {
        return res.status(429).json({ error: 'RATE_LIMITED' })
      }

      const grant = await resolveMailboxGrant(credentialDb as unknown as MailboxGrantDb, {
        grantToken,
        tag
      })
      if (!grant.ok) {
        return grant.reason === 'tag_mismatch'
          ? res.status(403).json({ error: 'MAILBOX_TAG_MISMATCH' })
          : res.status(404).json({ error: 'TOKEN_UNKNOWN' })
      }
      if (!(await checkRateLimit(hashGroupToken(tag), 'mailbox_credential_tag', 30, 60 * 60))) {
        return res.status(429).json({ error: 'RATE_LIMITED' })
      }

      if (pushSubscription && !isAllowedPushEndpoint(pushSubscription.endpoint)) {
        return res.status(400).json({ error: 'PUSH_ENDPOINT_REJECTED' })
      }
      const pushSealed = pushSubscription
        ? await sealAtRest(JSON.stringify(pushSubscription))
        : null
      const issued = await issueMailboxCredential(credentialDb, {
        tag,
        epoch: grant.epoch,
        pushSubscriptionSealed: pushSealed,
        expiresAt: grant.expiresAt
      })
      res.status(201).json({
        token: issued.token,
        tag,
        epoch: grant.epoch,
        expiresAt: issued.expiresAt.toISOString()
      })
    } catch (error) {
      next(error)
    }
  }
)

router.post('/push', zodValidate({ body: mailboxPushBodySchema }), async (req, res, next) => {
  try {
    const { tag, credential, subscription } = req.body as z.infer<typeof mailboxPushBodySchema>
    if (!(await checkRateLimit(hashGroupToken(credential), 'mailbox_push', 30, 60 * 60))) {
      return res.status(429).json({ error: 'RATE_LIMITED' })
    }
    const valid = await validateMailboxCredentials(credentialDb, {
      tags: [tag],
      credentials: [{ tag, credential }],
      now: new Date(),
      requireGrant: false
    })
    if (!valid.ok) {
      return res.status(403).json({ error: 'MAILBOX_CREDENTIAL_REJECTED' })
    }
    if (subscription && !isAllowedPushEndpoint(subscription.endpoint)) {
      return res.status(400).json({ error: 'PUSH_ENDPOINT_REJECTED' })
    }
    const sealed = subscription ? await sealAtRest(JSON.stringify(subscription)) : null
    await prisma.mailboxCredential.updateMany({
      where: { tag, tokenHash: hashMailboxCredentialToken(credential) },
      data: { pushSubscription: sealed }
    })
    res.json({ ok: true })
  } catch (error) {
    next(error)
  }
})

export default router
