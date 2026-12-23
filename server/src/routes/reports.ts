// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { Router } from 'express'
import { requireAuth } from '../middleware/auth.js'
import { env } from '../config.js'
import { generalLimiter } from '../middleware/rateLimiter.js'
import { prisma } from '../lib/prisma.js'
import { z } from 'zod'
import { zodValidate } from '../utils/validate.js'
import { sealAtRest } from '../utils/atRestSecrets.js'
import { buildDiscordReportPayload, type ReportKind } from '../utils/reportDiscord.js'
import { createRevealedSenderReport, type ReportRevealStore } from '../utils/reportReveal.js'
import { SEALED_SENDER_KINDS } from '@nyx/shared'

const router: Router = Router()
const REPORT_TTL_MS = env.reportRetentionDays * 24 * 60 * 60 * 1000
const reportExpiresAt = () => new Date(Date.now() + REPORT_TTL_MS)

async function notifyDiscord(reportId: string, kind: ReportKind, timestamp: Date): Promise<void> {
  const webhookUrl = env.discordReportWebhookUrl
  if (!webhookUrl) {
    console.warn('⚠️ DISCORD_REPORT_WEBHOOK_URL is not set. Report stored without notification.')
    return
  }
  try {
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildDiscordReportPayload({ reportId, kind, timestamp })),
      // [audit] A slow webhook must not hold the request: Node's fetch waits as
      // long as the other side keeps the socket open.
      signal: AbortSignal.timeout(5000)
    })
    if (!response.ok) {
      console.warn('[Reports] Discord webhook responded', response.status)
    }
  } catch (error) {
    console.warn(
      '[Reports] Discord webhook failed:',
      error instanceof Error ? error.message : 'unknown'
    )
  }
}

router.post(
  '/user',
  generalLimiter,
  requireAuth,
  zodValidate({
    body: z.object({
      reportedUserId: z.string().min(1).max(64),
      reason: z.string().max(2000).optional()
    })
  }),
  async (req, res, next) => {
    try {
      const { reportedUserId, reason } = req.body
      const reporter = req.user!

      const report = await prisma.report.create({
        data: {
          kind: 'USER',
          reporterSealed: await sealAtRest(reporter.id),
          reportedSealed: await sealAtRest(reportedUserId),
          detailsSealed: await sealAtRest(reason?.trim() || 'No reason provided'),
          expiresAt: reportExpiresAt()
        },
        select: { id: true, createdAt: true }
      })

      void notifyDiscord(report.id, 'USER', report.createdAt)
      res.json({ success: true, reportId: report.id })
    } catch (error) {
      next(error)
    }
  }
)

// Recipient-side report-reveal: the sender assertion is verified before the
// account is stored, so normal sealed sends never reveal the sender.
router.post(
  '/reveal',
  generalLimiter,
  requireAuth,
  zodValidate({
    body: z
      .object({
        kind: z.enum(SEALED_SENDER_KINDS),
        conversationId: z.string().min(1).max(64),
        recipientHandle: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
        content: z.string().min(1).max(200_000),
        bucket: z.number().int().min(0),
        senderUserId: z.string().min(1).max(64),
        senderSigningKeyV2: z.string().min(1).max(4000),
        sig: z.string().min(1).max(6000),
        reason: z.string().max(2000).optional()
      })
      .strict()
  }),
  async (req, res, next) => {
    try {
      const body = req.body as {
        kind: (typeof SEALED_SENDER_KINDS)[number]
        conversationId: string
        recipientHandle: string
        content: string
        bucket: number
        senderUserId: string
        senderSigningKeyV2: string
        sig: string
        reason?: string
      }
      const reporter = req.user!
      const revealed = await createRevealedSenderReport(
        prisma as unknown as ReportRevealStore,
        body,
        {
          reporterId: reporter.id,
          expiresAt: reportExpiresAt(),
          seal: sealAtRest
        }
      )
      if (!revealed.ok) {
        return res.status(400).json({ error: revealed.error })
      }
      void notifyDiscord(revealed.report.id, 'USER', revealed.report.createdAt)
      res.json({ success: true, reportId: revealed.report.id })
    } catch (error) {
      next(error)
    }
  }
)

router.post(
  '/',
  generalLimiter,
  requireAuth,
  zodValidate({
    body: z.object({
      title: z.string().min(1).max(200),
      description: z.string().min(1).max(10_000)
    })
  }),
  async (req, res, next) => {
    try {
      const { title, description } = req.body
      const user = req.user!

      const report = await prisma.report.create({
        data: {
          kind: 'BUG',
          reporterSealed: await sealAtRest(user.id),
          titleSealed: await sealAtRest(title),
          detailsSealed: await sealAtRest(description),
          expiresAt: reportExpiresAt()
        },
        select: { id: true, createdAt: true }
      })

      void notifyDiscord(report.id, 'BUG', report.createdAt)
      res.json({ success: true, message: 'Report sent successfully', reportId: report.id })
    } catch (error) {
      next(error)
    }
  }
)

export { router as reportRoutes }
