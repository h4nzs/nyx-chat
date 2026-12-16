// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { Router } from 'express'
import { requireAuth } from '../middleware/auth.js'
import { redisClient } from '../lib/redis.js'
import { resolvePushLinkToken, type PushLinkStore } from '../utils/pushLink.js'

const router: Router = Router()

router.post('/link', requireAuth, async (req, res) => {
  const token = typeof req.body?.token === 'string' ? req.body.token : ''
  const conversationId = token
    ? await resolvePushLinkToken(redisClient as unknown as PushLinkStore, {
        token,
        userId: req.user!.id,
      })
    : null

  if (!conversationId) {
    return res.status(404).json({ error: 'PUSH_LINK_INVALID' })
  }

  res.setHeader('Cache-Control', 'no-store')
  res.json({ conversationId })
})

export default router
