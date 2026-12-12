import { Router } from 'express'
import { requireAuth } from '../middleware/auth.js'
import { env } from '../config.js'
import { generalLimiter } from '../middleware/rateLimiter.js'
import { prisma } from '../lib/prisma.js'
import { z } from 'zod'
import { zodValidate } from '../utils/validate.js'
import { sealAtRest } from '../utils/atRestSecrets.js'
import { buildDiscordReportPayload, type ReportKind } from '../utils/reportDiscord.js'

const router: Router = Router()
// [docs/44 D] TTL kebijakan, bukan timestamp tersembunyi di query cleanup.
const REPORT_TTL_MS = env.reportRetentionDays * 24 * 60 * 60 * 1000
const reportExpiresAt = () => new Date(Date.now() + REPORT_TTL_MS)

/**
 * Kirim notifikasi opaque ke Discord (best-effort).
 *
 * Kegagalan webhook TIDAK boleh menggagalkan laporan: detailnya sudah tersimpan
 * di server, dan pengguna tidak bisa memperbaiki Discord dari aplikasi.
 */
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
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) {
      console.warn('[Reports] Discord webhook responded', response.status)
    }
  } catch (error) {
    console.warn('[Reports] Discord webhook failed:', error instanceof Error ? error.message : 'unknown')
  }
}

router.post('/user', generalLimiter, requireAuth, zodValidate({
  body: z.object({
    reportedUserId: z.string().min(1).max(64),
    reason: z.string().max(2000).optional(),
  })
}), async (req, res, next) => {
  try {
    const { reportedUserId, reason } = req.body
    const reporter = req.user!

    // Detail disimpan TER-SEAL: dump DB tidak memuat pasangan
    // "pelapor → terlapor" dalam bentuk identitas.
    const report = await prisma.report.create({
      data: {
        kind: 'USER',
        reporterSealed: await sealAtRest(reporter.id),
        reportedSealed: await sealAtRest(reportedUserId),
        detailsSealed: await sealAtRest(reason?.trim() || 'No reason provided'),
        expiresAt: reportExpiresAt(),
      },
      select: { id: true, createdAt: true },
    })

    // The report is stored; the webhook is best-effort and must not delay the
    // answer (see the timeout note in `notifyDiscord`).
    void notifyDiscord(report.id, 'USER', report.createdAt)
    res.json({ success: true, reportId: report.id })
  } catch (error) {
    next(error)
  }
})

router.post('/', generalLimiter, requireAuth, zodValidate({
  body: z.object({
    title: z.string().min(1).max(200),
    description: z.string().min(1).max(10_000),
    // Info perangkat sengaja tidak lagi diterima: tidak ada gunanya bagi
    // operator dan hanya menambah PII. Field dari klien lama dibuang oleh zod.
  })
}), async (req, res, next) => {
  try {
    const { title, description } = req.body
    const user = req.user!

    const report = await prisma.report.create({
      data: {
        kind: 'BUG',
        reporterSealed: await sealAtRest(user.id),
        titleSealed: await sealAtRest(title),
        detailsSealed: await sealAtRest(description),
        expiresAt: reportExpiresAt(),
      },
      select: { id: true, createdAt: true },
    })

    void notifyDiscord(report.id, 'BUG', report.createdAt)
    res.json({ success: true, message: 'Report sent successfully', reportId: report.id })
  } catch (error) {
    next(error)
  }
})

export { router as reportRoutes }
