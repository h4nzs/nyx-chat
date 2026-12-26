// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import express from 'express'
import { prisma } from '../lib/prisma.js'
import { requireAuth } from '../middleware/auth.js'
import { redisClient } from '../lib/redis.js'
import { storyAuthorTag, tagCandidates, resolveRoutingUser } from '../utils/routingIdentity.js'
import { identityTag } from '../utils/redisIdentity.js'
import { messageTimeBucket } from '../utils/temporalBucket.js'
import { z } from 'zod'
import { zodValidate } from '../utils/validate.js'
import { isValidObjectKey } from '../utils/uploadLimits.js'
import { deleteObjectsAndForget, type UploadLedgerDb } from '../utils/uploadsLedger.js'

const router = express.Router()

export const STORY_MAX_PAYLOAD_BYTES = 256 * 1024
export const STORY_CREATE_DAILY_LIMIT = 20

const STORY_VIEW_PER_HOUR = 120
const RATE_LIMIT_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return current
`

async function isStoryViewAllowed(
  requesterId: string,
  targetId: string
): Promise<'ok' | 'blocked' | 'rate_limited'> {
  const block = await prisma.blockedUser.findFirst({
    where: {
      blockerTag: { in: await tagCandidates(targetId) },
      blockedTag: { in: await tagCandidates(requesterId) }
    },
    select: { id: true }
  })
  if (block) return 'blocked'
  const hourBucket = Math.floor(Date.now() / 3_600_000)
  const key = `rl:story-view:${identityTag(requesterId)}:${identityTag(targetId)}:${hourBucket}`
  try {
    const count = Number(
      await redisClient.eval(RATE_LIMIT_LUA, { keys: [key], arguments: ['3600'] })
    )
    if (count > STORY_VIEW_PER_HOUR) return 'rate_limited'
  } catch (_e) {}
  return 'ok'
}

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

router.get('/user/:userId', requireAuth, async (req, res) => {
  try {
    if (!req.user) return res.status(401).json({ error: 'Authentication required.' })
    const requesterId = req.user.id
    const userId = String(req.params.userId)
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(userId)) {
      return res.status(400).json({ error: 'Invalid userId' })
    }
    if (userId !== requesterId) {
      const verdict = await isStoryViewAllowed(requesterId, userId)
      if (verdict === 'blocked') return res.status(403).json({ error: 'STORY_BLOCKED' })
      if (verdict === 'rate_limited')
        return res.status(429).json({ error: 'STORY_VIEW_RATE_LIMIT' })
    }
    const stories = await prisma.story.findMany({
      where: {
        authorTag: { in: await tagCandidates(userId) },
        expiresAt: { gt: new Date() }
      },
      orderBy: { createdAt: 'asc' }
    })

    res.json(stories.map((s) => toClientStory(s, userId)))
  } catch (error) {
    console.error('[Stories] Get active error:', error)
    res.status(500).json({ error: 'Failed to fetch active stories' })
  }
})

router.get('/:id', requireAuth, async (req, res) => {
  try {
    if (!req.user) return res.status(401).json({ error: 'Authentication required.' })
    const id = String(req.params.id)
    const story = await prisma.story.findUnique({ where: { id } })

    if (!story) {
      return res.status(404).json({ error: 'Story not found' })
    }

    if (story.expiresAt < new Date()) {
      return res.status(410).json({ error: 'Story has expired' })
    }

    const authorId = await resolveRoutingUser(story.authorTag)
    if (!authorId) return res.status(404).json({ error: 'Story not found' })

    if (authorId !== req.user.id) {
      const verdict = await isStoryViewAllowed(req.user.id, authorId)
      if (verdict === 'blocked') return res.status(403).json({ error: 'STORY_BLOCKED' })
      if (verdict === 'rate_limited')
        return res.status(429).json({ error: 'STORY_VIEW_RATE_LIMIT' })
    }

    res.json(toClientStory(story, authorId))
  } catch (error) {
    console.error('[Stories] Get error:', error)
    res.status(500).json({ error: 'Failed to fetch story' })
  }
})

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

    if (story.mediaObjectKey) {
      const shared = await prisma.story.findFirst({
        where: {
          mediaObjectKey: story.mediaObjectKey,
          id: { not: story.id },
          expiresAt: { gt: new Date() }
        },
        select: { id: true }
      })
      if (!shared) {
        await deleteObjectsAndForget(prisma as unknown as UploadLedgerDb, [story.mediaObjectKey])
      }
    }

    await prisma.story.delete({ where: { id } })
    res.json({ success: true })
  } catch (error) {
    console.error('[Stories] Delete error:', error)
    res.status(500).json({ error: 'Failed to delete story' })
  }
})

export default router
