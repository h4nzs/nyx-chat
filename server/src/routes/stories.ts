// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import express from 'express'
import { prisma } from '../lib/prisma.js'
import { requireAuth } from '../middleware/auth.js'
import { redisClient } from '../lib/redis.js'
import { storyAuthorTag, tagCandidates } from '../utils/routingIdentity.js'
import { identityTag } from '../utils/redisIdentity.js'
import { messageTimeBucket } from '../utils/temporalBucket.js'
import { z } from 'zod'
import { zodValidate } from '../utils/validate.js'
import { isValidObjectKey } from '../utils/uploadLimits.js'
import { deleteObjectsAndForget, type UploadLedgerDb } from '../utils/uploadsLedger.js'

const router = express.Router()

export const STORY_MAX_PAYLOAD_BYTES = 256 * 1024
export const STORY_CREATE_DAILY_LIMIT = 20

const RATE_LIMIT_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return current
`

function toClientStory(
  story: { id: string; encryptedPayload: string; createdAt: Date; expiresAt: Date },
  senderId: string
) {
  return {
    id: story.id,
    encryptedPayload: story.encryptedPayload,
    createdAt: story.createdAt,
    expiresAt: story.expiresAt,
    senderId
  }
}

router.post(
  '/',
  requireAuth,
  zodValidate({
    body: z.object({
      encryptedPayload: z.string().min(1).max(STORY_MAX_PAYLOAD_BYTES),
      mediaObjectKey: z.string().max(255).optional()
    })
  }),
  async (req, res) => {
    try {
      const { encryptedPayload, mediaObjectKey } = req.body
      const userId = req.user!.id

      if (mediaObjectKey !== undefined) {
        if (!isValidObjectKey(mediaObjectKey)) {
          return res.status(400).json({ error: 'Invalid mediaObjectKey' })
        }
        const owned = await prisma.uploadedObject.findFirst({
          where: { objectKey: mediaObjectKey, ownerTag: { in: await tagCandidates(userId) } },
          select: { id: true }
        })
        if (!owned) {
          return res.status(403).json({ error: 'Media object not owned by user' })
        }
        const inUse = await prisma.story.findFirst({
          where: { mediaObjectKey, expiresAt: { gt: new Date() } },
          select: { id: true }
        })
        if (inUse) {
          return res.status(409).json({ error: 'STORY_MEDIA_IN_USE' })
        }
      }

      const quotaKey = `rl:story-create:${identityTag(userId)}`
      try {
        const count = Number(
          await redisClient.eval(RATE_LIMIT_LUA, { keys: [quotaKey], arguments: ['86400'] })
        )
        if (count > STORY_CREATE_DAILY_LIMIT) {
          return res.status(429).json({ error: 'STORY_RATE_LIMIT' })
        }
      } catch (_e) {}

      const createdAt = messageTimeBucket()
      const expiresAt = new Date(createdAt.getTime() + 24 * 60 * 60 * 1000)

      const story = await prisma.story.create({
        data: {
          authorTag: await storyAuthorTag(userId),
          encryptedPayload,
          mediaObjectKey: mediaObjectKey ?? null,
          createdAt,
          expiresAt
        }
      })

      res.status(201).json(toClientStory(story, userId))
    } catch (error) {
      console.error('[Stories] Create error:', error)
      res.status(500).json({ error: 'Failed to create story' })
    }
  }
)

// Story content and keys travel only through E2EE messages; the server must not
// expose a lookup endpoint that tells any logged-in user who posted a story.
router.delete('/:id', requireAuth, async (req, res) => {
  try {
    const id = String(req.params.id)
    const userId = req.user!.id

    const story = await prisma.story.findUnique({ where: { id } })

    if (!story) {
      return res.status(404).json({ error: 'Story not found' })
    }

    const myTags = await tagCandidates(userId)
    const isOwner = myTags.includes(story.authorTag)
    if (!isOwner) {
      return res.status(403).json({ error: 'Unauthorized to delete this story' })
    }

    const mediaObjectKey = story.mediaObjectKey
    let deleteMedia = false
    if (mediaObjectKey) {
      const shared = await prisma.story.findFirst({
        where: {
          mediaObjectKey,
          id: { not: story.id },
          expiresAt: { gt: new Date() }
        },
        select: { id: true }
      })
      deleteMedia = !shared
    }

    await prisma.story.delete({ where: { id } })
    if (deleteMedia && mediaObjectKey) {
      await deleteObjectsAndForget(prisma as unknown as UploadLedgerDb, [mediaObjectKey]).catch(
        (error) => console.warn('[Stories] Media delete failed after story removal:', error)
      )
    }
    res.json({ success: true })
  } catch (error) {
    console.error('[Stories] Delete error:', error)
    res.status(500).json({ error: 'Failed to delete story' })
  }
})

export default router
