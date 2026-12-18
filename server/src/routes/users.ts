// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { sendJsonToUser, emitEventToUser, emitEventToUsers } from '../network/redisBridge.js'
import { clearAuthCookies, revokeFamily } from '../utils/sessionUtils.js'
import { redisClient } from '../lib/redis.js'
import { TransportOpCode } from '@nyx/shared'
import { identityTag } from '../utils/redisIdentity.js'
import { Router } from 'express'
import { verifyPassword } from '../utils/password.js'
import { env } from '../config.js'
import {
  deleteUserWithTombstone,
  revokeDeletedAccountAccess,
  type AccountRevokeRedis,
  type UserDeletionDb
} from '../utils/accountDeletion.js'
import { dayBucket } from '../utils/temporalBucket.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth } from '../middleware/auth.js'
import { searchIpLimiter, searchLimiter } from '../middleware/rateLimiter.js'
import { z } from 'zod'
import { zodValidate } from '../utils/validate.js'
import { ApiError } from '../utils/errors.js'
import { sanitizeForLog } from '../utils/logger.js'
import { SEARCH_OPRF_SUITE, type UserId } from '@nyx/shared'
import { AuthJwtPayload } from '../types/auth.js'
import {
  identifierLookupCandidates,
  isSearchableIdentifier,
  isShareId,
  openAtRest
} from '../utils/atRestSecrets.js'
import { ensureUserShareId } from '../utils/userShareId.js'
import { ACCESS_TOKEN_TTL_SECONDS, verifyTypedToken } from '../utils/jwt.js'
import {
  purgeSealedUserRows,
  resolveRoutingUser,
  revokeConversationTokens,
  routingCandidates,
  tagCandidates,
  type SealedOwnedRowsPrisma
} from '../utils/routingIdentity.js'
import { identityKey } from '../utils/redisIdentity.js'
import { revokeUserTokens } from '../utils/authGate.js'
import { invalidateActiveDeviceCache } from '../utils/redisResilience.js'
import { markPirSnapshotDirty } from '../pir/dirty.js'
import { evaluateSearchOprf, isSearchOprfEnabled } from '../utils/searchOprf.js'
import { purgeUserCloudObjects, type UploadLedgerDb } from '../utils/uploadsLedger.js'

const router: Router = Router()
router.use(requireAuth)

router.get('/me', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const userId = req.user.id

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        usernameHash: true,
        shareId: true,
        role: true,
        encryptedProfile: true,
        isVerified: true,
        hasCompletedOnboarding: true,
        autoDestructDays: true
      }
    })

    if (!user) throw new ApiError(404, 'User not found')
    const shareId = await ensureUserShareId(user)

    res.json({ ...user, shareId })
  } catch (error) {
    next(error)
  }
})

router.get('/me/devices', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const userId = req.user.id
    const authUser = req.user as AuthJwtPayload

    const devices = await prisma.device.findMany({
      where: { userId },
      orderBy: [{ lastActiveAt: 'desc' }, { createdAt: 'desc' }],
      select: { id: true, nameSealed: true, lastActiveAt: true, createdAt: true }
    })

    res.json(
      await Promise.all(
        devices.map(async (d) => ({
          id: d.id,
          name: (await openAtRest(d.nameSealed)) ?? 'Unknown Device',
          lastActiveAt: d.lastActiveAt,
          createdAt: d.createdAt,
          isCurrent: d.id === authUser.deviceId
        }))
      )
    )
  } catch (error) {
    next(error)
  }
})

router.get('/me/blocked', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const userId = req.user.id

    const rows = await prisma.blockedUser.findMany({
      where: { blockerTag: { in: await tagCandidates(userId) } },
      select: { blockedTag: true }
    })

    const blockedIds = (
      await Promise.all(rows.map((r) => resolveRoutingUser(r.blockedTag)))
    ).filter((id): id is string => !!id)

    if (blockedIds.length === 0) return res.json([])

    const blockedUsers = await prisma.user.findMany({
      where: { id: { in: blockedIds } },
      select: { id: true, encryptedProfile: true, isVerified: true }
    })

    res.json(blockedUsers)
  } catch (error) {
    next(error)
  }
})

router.get('/me/contact-bundle', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { encryptedContactBundle: true, contactBundleVersion: true }
    })
    if (!user?.encryptedContactBundle) return res.json({ encryptedBundle: null })
    const requested = req.query.version !== undefined ? Number(req.query.version) : null
    if (
      requested !== null &&
      Number.isFinite(requested) &&
      user.contactBundleVersion === requested
    ) {
      return res.json({ encryptedBundle: null, unchanged: true })
    }
    res.json({ encryptedBundle: user.encryptedContactBundle, version: user.contactBundleVersion })
  } catch (error) {
    next(error)
  }
})

const CONTACT_BUNDLE_MAX_CHARS = 512 * 1024
const CONTACT_BUNDLE_PUT_PER_HOUR = 30
router.put(
  '/me/contact-bundle',
  zodValidate({
    body: z.object({
      encryptedBundle: z.string().min(1).max(CONTACT_BUNDLE_MAX_CHARS),
      version: z.number().int().min(0).max(0x7fffffff)
    })
  }),
  async (req, res, next) => {
    try {
      if (!req.user) throw new ApiError(401, 'Authentication required.')
      const { encryptedBundle, version } = req.body as { encryptedBundle: string; version: number }
      const windowKey = `rl:contact-bundle:${identityTag(req.user.id)}:${Math.floor(Date.now() / 3_600_000)}`
      const count = Number(
        await redisClient.eval(
          `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return current
`,
          { keys: [windowKey], arguments: ['3600'] }
        )
      )
      if (count > CONTACT_BUNDLE_PUT_PER_HOUR) {
        return res.status(429).json({ error: 'CONTACT_BUNDLE_RATE_LIMIT' })
      }
      await prisma.user.update({
        where: { id: req.user.id },
        data: { encryptedContactBundle: encryptedBundle, contactBundleVersion: version }
      })
      res.json({ success: true })
    } catch (error) {
      next(error)
    }
  }
)

router.delete('/me/contact-bundle', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    await prisma.user.update({
      where: { id: req.user.id },
      data: { encryptedContactBundle: null, contactBundleVersion: null }
    })
    res.json({ success: true })
  } catch (error) {
    next(error)
  }
})

router.put(
  '/me',
  zodValidate({
    body: z.object({
      encryptedProfile: z.string().optional(),
      autoDestructDays: z.number().min(0).max(365).optional()
    })
  }),
  async (req, res, next) => {
    try {
      if (!req.user) throw new ApiError(401, 'Authentication required.')
      const userId = req.user.id
      const { encryptedProfile, autoDestructDays } = req.body

      const existingUser = await prisma.user.findUnique({ where: { id: userId } })
      const dataToUpdate: {
        encryptedProfile?: string
        autoDestructDays?: number
        lastActiveDay?: Date
        profileVersion?: { increment: number }
      } = {}
      if (encryptedProfile !== undefined) dataToUpdate.encryptedProfile = encryptedProfile
      if (autoDestructDays !== undefined) {
        dataToUpdate.autoDestructDays = autoDestructDays
        if (existingUser?.autoDestructDays !== autoDestructDays)
          dataToUpdate.lastActiveDay = dayBucket()
      }
      if (encryptedProfile !== undefined && encryptedProfile !== existingUser?.encryptedProfile) {
        dataToUpdate.profileVersion = { increment: 1 }
      }

      const updatedUser = await prisma.user.update({
        where: { id: userId },
        data: dataToUpdate,
        select: {
          id: true,
          encryptedProfile: true,
          isVerified: true,
          hasCompletedOnboarding: true,
          autoDestructDays: true
        }
      })

      if (
        encryptedProfile !== undefined &&
        (!existingUser || encryptedProfile !== existingUser.encryptedProfile)
      ) {
        void markPirSnapshotDirty('profile-update')
        await emitEventToUser(userId, 'user:updated', {
          id: updatedUser.id as UserId,
          encryptedProfile: updatedUser.encryptedProfile
        })

        try {
          const myCandidates = await routingCandidates(userId)
          const memberships = await prisma.userHiddenConversation.findMany({
            where: { userId: { in: myCandidates } },
            select: { conversationId: true }
          })
          const convIds = memberships.map((m) => m.conversationId)
          if (convIds.length > 0) {
            const peers = await prisma.userHiddenConversation.findMany({
              where: {
                conversationId: { in: convIds },
                userId: { not: null, notIn: myCandidates }
              },
              select: { userId: true },
              distinct: ['userId']
            })
            const peerPayload = {
              id: updatedUser.id as UserId,
              encryptedProfile: updatedUser.encryptedProfile
            }
            const peerIds = new Set<string>()
            for (const p of peers) {
              const peerId = await resolveRoutingUser(p.userId)
              if (peerId) peerIds.add(peerId)
            }
            if (peerIds.size > 0) {
              await emitEventToUsers(Array.from(peerIds), 'user:updated', peerPayload)
            }
          }
        } catch (broadcastErr) {
          console.warn('[Profile] Failed to broadcast profile update to peers:', broadcastErr)
        }
      }

      res.json(updatedUser)
    } catch (error) {
      next(error)
    }
  }
)

router.post('/:id/block', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const blockerId = req.user.id
    const blockedId = req.params.id

    if (blockerId === blockedId) throw new ApiError(400, 'You cannot block yourself.')

    const targetUser = await prisma.user.findUnique({ where: { id: blockedId } })
    if (!targetUser) throw new ApiError(404, 'User not found.')

    const [blockerCandidates, blockedCandidates] = [
      await tagCandidates(blockerId),
      await tagCandidates(blockedId)
    ]
    const existingBlock = await prisma.blockedUser.findFirst({
      where: {
        blockerTag: { in: blockerCandidates },
        blockedTag: { in: blockedCandidates }
      },
      select: { id: true }
    })
    if (!existingBlock) {
      await prisma.blockedUser.create({
        data: { blockerTag: blockerCandidates[0]!, blockedTag: blockedCandidates[0]! }
      })
    }

    res.json({ message: 'User blocked successfully', blockedId })
  } catch (error) {
    next(error)
  }
})

router.delete('/:id/block', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const blockerId = req.user.id
    const blockedId = req.params.id

    await prisma.blockedUser.deleteMany({
      where: {
        blockerTag: { in: await tagCandidates(blockerId) },
        blockedTag: { in: await tagCandidates(blockedId) }
      }
    })

    res.json({ message: 'User unblocked successfully', blockedId })
  } catch (error) {
    next(error)
  }
})

router.delete('/me/devices/:deviceId', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const authUser = req.user as AuthJwtPayload
    const targetDeviceId = req.params.deviceId

    const deletedInfo = await prisma.device.deleteMany({
      where: { id: targetDeviceId, userId: authUser.id }
    })

    if (deletedInfo.count === 0) {
      throw new ApiError(404, 'Device not found or already removed.')
    }

    await prisma.refreshToken.deleteMany({
      where: { deviceId: targetDeviceId }
    })

    let currentDeviceId = typeof authUser.deviceId === 'string' ? authUser.deviceId : ''
    if (currentDeviceId !== targetDeviceId) {
      const stored = await redisClient
        .get(identityKey('active_device', authUser.id))
        .catch(() => null)
      if (typeof stored === 'string') currentDeviceId = stored
    }
    const isCurrentDevice = currentDeviceId === targetDeviceId

    if (isCurrentDevice) {
      await revokeUserTokens(redisClient, authUser.id)

      try {
        await redisClient.del(identityKey('active_device', authUser.id))
        await invalidateActiveDeviceCache(authUser.id, redisClient)
      } catch (_re) {}

      await revokeConversationTokens(prisma, authUser.id).catch((e: unknown) => {
        console.error('[Users] failed to bump conversation token epochs:', e)
        return 0
      })

      try {
        await sendJsonToUser(
          authUser.id,
          TransportOpCode.KICK,
          { deviceId: targetDeviceId },
          false,
          targetDeviceId
        )
      } catch (err) {
        console.error('[Users] Failed to send KICK to device:', err)
      }
    }

    await Promise.all([
      redisClient.del(identityKey('cache:keys:bundle', authUser.id)),
      redisClient.del(identityKey('cache:keys:public', authUser.id))
    ]).catch((e: unknown) => {
      console.error('[Users] failed to invalidate key cache:', e)
    })

    res.json({ message: 'Device access revoked successfully.' })
  } catch (e) {
    next(e)
  }
})

router.post('/me/complete-onboarding', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    await prisma.user.update({ where: { id: req.user.id }, data: { hasCompletedOnboarding: true } })
    void markPirSnapshotDirty('onboarding-complete')
    res.status(200).json({ success: true })
  } catch (error) {
    next(error)
  }
})

router.delete(
  '/me',
  zodValidate({
    body: z.object({
      password: z.string()
    })
  }),
  async (req, res, next) => {
    try {
      if (!req.user) throw new ApiError(401, 'Authentication required.')
      const userId = req.user.id
      const { password } = req.body

      const user = await prisma.user.findUnique({ where: { id: userId } })
      if (!user) throw new ApiError(404, 'User not found')

      const ok = await verifyPassword(password, user.passwordHash)
      if (!ok) throw new ApiError(401, 'Invalid password')

      const marked = await prisma.user.updateMany({
        where: { id: userId, deletionStartedAt: null },
        data: { deletionStartedAt: new Date() }
      })
      if (marked.count !== 1) {
        throw new ApiError(409, 'ACCOUNT_DELETION_IN_PROGRESS')
      }

      let accountDeleted = false
      try {
        try {
          await purgeUserCloudObjects(prisma as unknown as UploadLedgerDb, userId)
        } catch (error) {
          console.error(
            '[Users] failed to delete cloud objects on account deletion:',
            sanitizeForLog(String(error))
          )
          throw new ApiError(503, 'ACCOUNT_DELETE_STORAGE_UNAVAILABLE')
        }

        await purgeSealedUserRows(prisma as unknown as SealedOwnedRowsPrisma, userId)

        await deleteUserWithTombstone(prisma as unknown as UserDeletionDb, {
          userId,
          usernameHash: user.usernameHash,
          retentionDays: env.deletedAccountRetentionDays
        })
        accountDeleted = true
        await revokeDeletedAccountAccess(
          redisClient as unknown as AccountRevokeRedis,
          prisma,
          userId
        )
      } finally {
        if (!accountDeleted) {
          await prisma.user
            .updateMany({
              where: { id: userId },
              data: { deletionStartedAt: null }
            })
            .catch((resetError: unknown) => {
              console.error(
                '[Users] failed to reset the account deletion marker:',
                sanitizeForLog(String(resetError))
              )
            })
        }
      }
      void markPirSnapshotDirty('account-delete')

      clearAuthCookies(res)

      try {
        await emitEventToUser(userId, 'auth:banned', { reason: 'Account deleted' })
        await sendJsonToUser(userId, TransportOpCode.KICK, { reason: 'Account deleted' })
      } catch (err) {
        console.error('[Users] Failed to send KICK on deletion:', err)
      }

      res.status(204).send()
    } catch (error) {
      next(error)
    }
  }
)

router.post('/me/logout', async (req, res, next) => {
  try {
    const authUser = req.user as AuthJwtPayload | undefined
    if (!authUser) throw new ApiError(401, 'Authentication required.')
    const refreshToken = req.cookies?.rt
    let deviceId = authUser.deviceId ?? null
    if (refreshToken) {
      const payload = verifyTypedToken(String(refreshToken), ['refresh'])
      if (payload && typeof payload.jti === 'string') {
        const stored = await prisma.refreshToken.findUnique({
          where: { jti: payload.jti },
          select: { familyId: true, deviceId: true, device: { select: { userId: true } } }
        })
        if (stored && stored.device?.userId === authUser.id) {
          await revokeFamily(stored.familyId)
          deviceId = stored.deviceId ?? deviceId
        }
      }
    }

    await revokeUserTokens(redisClient, authUser.id)

    const accessJti = authUser.jti
    if (accessJti) {
      await redisClient
        .setEx(`revoked_jti:${accessJti}`, ACCESS_TOKEN_TTL_SECONDS, '1')
        .catch((error: unknown) => console.warn('[Auth] Failed to blacklist logout JTI:', error))
    }

    try {
      await redisClient.del(identityKey('active_device', authUser.id))
      await invalidateActiveDeviceCache(authUser.id, redisClient)
    } catch (_re) {}

    await revokeConversationTokens(prisma, authUser.id).catch((e: unknown) => {
      console.error('[Users] failed to bump conversation token epochs:', e)
      return 0
    })

    try {
      const targetDeviceId = deviceId ?? undefined
      await emitEventToUser(
        authUser.id,
        'force_logout',
        { reason: 'logout', deviceId: targetDeviceId },
        targetDeviceId
      )
      await sendJsonToUser(
        authUser.id,
        TransportOpCode.KICK,
        { reason: 'LOGOUT', deviceId: targetDeviceId },
        false,
        targetDeviceId
      )
    } catch (err) {
      console.error('[Users] Failed to send KICK/force_logout for logout:', err)
    }

    clearAuthCookies(res)
    res.status(200).json({ success: true })
  } catch (error) {
    next(error)
  }
})

router.post('/search/oprf', searchIpLimiter, searchLimiter, async (req, res, next) => {
  try {
    if (!isSearchOprfEnabled()) throw new ApiError(503, 'PIR_OPRF_DISABLED')
    const { blinded } = req.body ?? {}
    if (typeof blinded !== 'string' || blinded.length !== 43 || !/^[A-Za-z0-9_-]+$/.test(blinded)) {
      throw new ApiError(400, 'INVALID_OPRF_BLINDED')
    }
    const blindedBytes = Buffer.from(blinded, 'base64url')
    if (blindedBytes.length !== 32 || blindedBytes.toString('base64url') !== blinded) {
      throw new ApiError(400, 'INVALID_OPRF_BLINDED')
    }
    let evaluated: Uint8Array
    try {
      evaluated = evaluateSearchOprf(new Uint8Array(blindedBytes))
    } catch {
      throw new ApiError(400, 'INVALID_OPRF_BLINDED')
    }
    res.setHeader('Cache-Control', 'no-store')
    res.json({
      suite: SEARCH_OPRF_SUITE,
      evaluated: Buffer.from(evaluated).toString('base64url')
    })
  } catch (error) {
    next(error)
  }
})

router.get('/search', searchIpLimiter, searchLimiter, async (req, res, next) => {
  try {
    const { q } = req.query
    if (!q || typeof q !== 'string') throw new ApiError(400, 'Search query is required.')

    if (!req.user) throw new ApiError(401, 'Authentication required.')

    if (!isSearchableIdentifier(q)) {
      throw new ApiError(
        400,
        'INVALID_IDENTIFIER_HASH: Search only accepts an identifier hash (43 base64url characters or 64 hex).'
      )
    }

    const shareLookup = isShareId(q)
    const users = await prisma.user.findMany({
      where: shareLookup
        ? { shareId: q.trim() }
        : {
            OR: [{ usernameHash: { in: identifierLookupCandidates(q) } }, { oprfIndex: q }]
          },
      take: shareLookup ? 1 : 20,
      select: {
        id: true,
        encryptedProfile: true,
        isVerified: true,
        hasCompletedOnboarding: true,
        devices: {
          orderBy: [{ lastActiveAt: 'desc' }, { createdAt: 'desc' }],
          take: 1,
          select: { pqPublicKey: true, signingKeyV2: true }
        }
      }
    })

    const mappedUsers = users.map((user) => {
      const latestDevice = user.devices[0]
      return {
        id: user.id,
        encryptedProfile: user.encryptedProfile,
        isVerified: user.isVerified,
        hasCompletedOnboarding: user.hasCompletedOnboarding,
        pqPublicKey: latestDevice?.pqPublicKey
          ? Buffer.from(latestDevice.pqPublicKey).toString('base64url')
          : null,
        signingKeyV2: latestDevice?.signingKeyV2
          ? Buffer.from(latestDevice.signingKeyV2).toString('base64url')
          : null
      }
    })

    res.json(mappedUsers)
  } catch (error) {
    next(error)
  }
})

router.get('/:id', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const user = await prisma.user.findUnique({
      where: { id: req.params.id },
      select: {
        id: true,
        encryptedProfile: true,
        isVerified: true,
        hasCompletedOnboarding: true,
        devices: {
          orderBy: [{ lastActiveAt: 'desc' }, { createdAt: 'desc' }],
          take: 1,
          select: { pqPublicKey: true, signingKeyV2: true }
        }
      }
    })
    if (!user) return res.status(404).json({ error: 'User not found' })

    const latestDevice = user.devices[0]
    res.json({
      id: user.id,
      encryptedProfile: user.encryptedProfile,
      isVerified: user.isVerified,
      hasCompletedOnboarding: user.hasCompletedOnboarding,
      pqPublicKey: latestDevice?.pqPublicKey
        ? Buffer.from(latestDevice.pqPublicKey).toString('base64url')
        : null,
      signingKeyV2: latestDevice?.signingKeyV2
        ? Buffer.from(latestDevice.signingKeyV2).toString('base64url')
        : null
    })
  } catch (error) {
    next(error)
  }
})

export default router
