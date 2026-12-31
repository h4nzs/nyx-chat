// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { Router } from 'express'
import { env } from '../config.js'
import { previewTokenLimiter } from '../middleware/rateLimiter.js'
import { requireAuth } from '../middleware/auth.js'
import { PREVIEW_TOKEN_TTL_SEC, signPreviewToken } from '../egress/token.js'

const router: Router = Router()

// Only an anonymous capability is issued here; the target URL goes to the
// separate egress gateway inside an OHTTP envelope, never to the API.
router.post('/token', requireAuth, previewTokenLimiter, (req, res) => {
  if (env.previewTokenSecret.length < 32) {
    res.status(503).json({ error: 'PREVIEW_EGRESS_UNAVAILABLE' })
    return
  }
  res.setHeader('Cache-Control', 'private, no-store')
  res.json({
    token: signPreviewToken(env.previewTokenSecret),
    expiresInSeconds: PREVIEW_TOKEN_TTL_SEC
  })
})

export default router
