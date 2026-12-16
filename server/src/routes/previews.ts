// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { Router } from 'express'
import {
  fetchImagePinned,
  getSecureLinkPreview,
  validateRedirectChain
} from '../utils/secureLinkPreview.js'
import { requireAuth } from '../middleware/auth.js'

const router: Router = Router()

function safeHost(raw: unknown): string {
  try {
    return new URL(String(raw)).hostname
  } catch {
    return 'invalid-url'
  }
}

router.post('/', requireAuth, async (req, res, _next) => {
  const { url } = req.body ?? {}
  if (!url) {
    return res.status(400).json({ error: 'URL is required' })
  }

  try {
    res.json(await getSecureLinkPreview(url))
  } catch (_error) {
    console.warn('[Link Preview] Failed to fetch metadata for host:', safeHost(url))
    res
      .status(400)
      .json({ error: 'Failed to extract link preview. Target site is protected or unreachable.' })
  }
})

router.post('/image', requireAuth, async (req, res, _next) => {
  const targetUrl = String(req.body?.url ?? '')
  if (!targetUrl) return res.status(400).json({ error: 'URL is required' })

  try {
    const safeUrl = await validateRedirectChain(targetUrl)

    const image = await fetchImagePinned(safeUrl)

    res.setHeader('Content-Type', image.contentType)
    res.setHeader('Cache-Control', 'private, no-store')
    res.send(image.body)
  } catch (_error) {
    console.error('[Link Preview] Image proxy failed for host:', safeHost(targetUrl))
    res.status(400).json({ error: 'Could not proxy image' })
  }
})

export default router
