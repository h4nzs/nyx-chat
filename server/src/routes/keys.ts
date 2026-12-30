// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { Router } from 'express'
import { prisma } from '../lib/prisma.js'
import { requireAuth } from '../middleware/auth.js'
import { generalLimiter } from '../middleware/rateLimiter.js'
import { z } from 'zod'
import { zodValidate } from '../utils/validate.js'
import { ApiError } from '../utils/errors.js'
import { Buffer } from 'buffer'
import { redisClient } from '../lib/redis.js'
import { identityKey, identityTag } from '../utils/redisIdentity.js'
import { identityKeysChanged, publishIdentityKeyChange } from '../utils/ktIdentityLog.js'
import {
  buildTurnIceServers,
  isCoturnConfigured,
  mintTurnCredential,
  parseTurnUrls,
  type TurnIceServer
} from '../utils/turnCredentials.js'
import type { AuthJwtPayload, IDeviceTemplate, IPreKeyBundle } from '@nyx/shared'
import { makeOtpkQuotaGate } from '../utils/otpkQuota.js'
import {
  validateEncryptedPrivateKeysPayload,
  toEncryptedPrivateKeyPatch
} from '../utils/encryptedKeysSync.js'
import {
  parseCachedDeviceTemplates,
  parseOtpkMode,
  requireBundleDevice,
  toDeviceTemplate,
  toPreKeyBundle,
  toPublicDeviceBundle
} from '../utils/keyBundle.js'
import { claimOneTimePreKey, countRemainingPreKeys, packPreKeyPage } from '../utils/preKeyPage.js'
import {
  buildBundleV2Message,
  BUNDLE_V2_FIELD_LENGTHS,
  ML_DSA_65_SIGNATURE_BYTES,
  PQ_V2_DOMAINS
} from '@nyx/shared'
import { verifyMlDsaSignature } from '../utils/mlDsa.js'
import { markPirSnapshotDirty } from '../pir/dirty.js'

const OTPK_QUOTA_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return current
`

const consumeOtpkQuota = makeOtpkQuotaGate(async (key, ttlSeconds) =>
  Number(
    await redisClient.eval(OTPK_QUOTA_LUA, {
      keys: [key],
      arguments: [String(ttlSeconds)]
    })
  )
)

const router: Router = Router()

const base64UrlRegex = /^[A-Za-z0-9_-]+$/

router.post(
  '/prekey-bundle',
  requireAuth,
  zodValidate({
    body: z.object({
      pqIdentityKey: z.string().regex(base64UrlRegex, 'Invalid pq identity key format'),
      encryptedPrivateKeys: z.string().min(1).max(100_000).optional(),
      usernameHash: z.string().regex(base64UrlRegex, 'Invalid identifier format').optional(),
      signedPreKey: z.object({
        pqKey: z.string().regex(base64UrlRegex, 'Invalid pq pre-key format')
      }),
      signingKeyV2: z.string().regex(base64UrlRegex, 'Invalid v2 signing key format'),
      signatureV2: z.string().regex(base64UrlRegex, 'Invalid v2 signature format')
    })
  }),
  async (req, res, next) => {
    try {
      if (!req.user) throw new ApiError(401, 'Authentication required.')

      const authUser = req.user as AuthJwtPayload
      if (!authUser.deviceId) throw new ApiError(400, 'Device ID missing from session.')

      const deviceId = String(authUser.deviceId)
      const { pqIdentityKey, signedPreKey, signingKeyV2, signatureV2, usernameHash } = req.body

      const pqIdentityBuf = Buffer.from(pqIdentityKey, 'base64url')
      const pqSignedPreKeyBuf = Buffer.from(signedPreKey.pqKey, 'base64url')
      const signingKeyV2Buf = Buffer.from(signingKeyV2, 'base64url')
      const signatureV2Buf = Buffer.from(signatureV2, 'base64url')
      if (
        pqIdentityBuf.length !== BUNDLE_V2_FIELD_LENGTHS.pqIdentityKey ||
        pqSignedPreKeyBuf.length !== BUNDLE_V2_FIELD_LENGTHS.pqSignedPreKey ||
        signingKeyV2Buf.length !== BUNDLE_V2_FIELD_LENGTHS.signingKeyV2 ||
        signatureV2Buf.length !== ML_DSA_65_SIGNATURE_BYTES
      ) {
        throw new ApiError(400, 'Invalid v2 bundle material size.')
      }
      const message = buildBundleV2Message({
        pqIdentityKey: pqIdentityBuf,
        pqSignedPreKey: pqSignedPreKeyBuf,
        signingKeyV2: signingKeyV2Buf
      })
      if (
        !verifyMlDsaSignature({
          signature: signatureV2Buf,
          message,
          publicKey: signingKeyV2Buf,
          domain: PQ_V2_DOMAINS.BUNDLE
        })
      ) {
        throw new ApiError(400, 'Invalid v2 bundle signature.')
      }

      const previousIdentity = await prisma.device.findUnique({
        where: { id: deviceId },
        select: { pqPublicKey: true, signingKeyV2: true }
      })

      const encryptedKeysPayload = validateEncryptedPrivateKeysPayload(
        req.body.encryptedPrivateKeys
      )

      await prisma.$transaction(async (tx) => {
        await tx.preKeyPage.deleteMany({ where: { deviceId } })

        await tx.preKeyBundle.upsert({
          where: { deviceId },
          update: {
            pqIdentityKey: pqIdentityBuf,
            pqKey: pqSignedPreKeyBuf,
            signatureV2: signatureV2Buf
          },
          create: {
            deviceId,
            pqIdentityKey: pqIdentityBuf,
            pqKey: pqSignedPreKeyBuf,
            signatureV2: signatureV2Buf
          }
        })

        await tx.device.update({
          where: { id: deviceId },
          data: {
            pqPublicKey: pqIdentityBuf,
            signingKeyV2: signingKeyV2Buf,
            ...(encryptedKeysPayload !== undefined &&
              toEncryptedPrivateKeyPatch(encryptedKeysPayload))
          }
        })
      })

      if (
        identityKeysChanged(previousIdentity, {
          pqIdentityKey: pqIdentityBuf,
          signingKeyV2: signingKeyV2Buf
        })
      ) {
        void publishIdentityKeyChange({
          userId: authUser.id,
          usernameHash,
          pqIdentityKey: pqIdentityBuf,
          signingKeyV2: signingKeyV2Buf
        })
      }

      void markPirSnapshotDirty('prekey-bundle')

      res.status(201).json({ message: 'Pre-key bundle updated successfully.' })

      try {
        const userId = authUser.id
        await redisClient.del(identityKey('cache:keys:bundle', userId))
        await redisClient.del(identityKey('cache:keys:public', userId))
      } catch (cacheError) {
        console.error('[Cache] Failed to invalidate bundle cache:', cacheError)
      }
    } catch (e) {
      next(e)
    }
  }
)

router.post(
  '/upload-otpk',
  requireAuth,
  zodValidate({
    body: z.object({
      keys: z
        .array(
          z.object({
            keyId: z.number(),
            pqPublicKey: z.string().regex(base64UrlRegex, 'Must be base64url')
          })
        )
        .min(1)
        .max(100)
    })
  }),
  async (req, res, next) => {
    try {
      if (!req.user) throw new ApiError(401, 'Authentication required.')
      const authUser = req.user as AuthJwtPayload
      const deviceId = authUser.deviceId
      if (!deviceId) throw new ApiError(400, 'Device ID missing from session.')

      const { keys } = req.body

      const page = packPreKeyPage(
        keys.map((k: { keyId: number; pqPublicKey: string }) => ({
          keyId: k.keyId,
          pqPublicKey: Buffer.from(k.pqPublicKey, 'base64url')
        }))
      )

      const overlap = await prisma.preKeyPage.findFirst({
        where: {
          deviceId,
          startKeyId: { lte: page.endKeyId },
          endKeyId: { gte: page.startKeyId }
        },
        select: { id: true }
      })
      if (overlap) {
        res.status(200).json({ message: 'Pre-key page already stored.' })
        return
      }

      try {
        await prisma.preKeyPage.create({
          data: { deviceId, ...page, pqPublicKeys: new Uint8Array(page.pqPublicKeys) }
        })
      } catch (e: unknown) {
        if (
          typeof e === 'object' &&
          e !== null &&
          'code' in e &&
          (e as Record<string, unknown>).code === 'P2002'
        ) {
          res.status(200).json({ message: 'Pre-key page already stored.' })
          return
        }
        throw e
      }

      res.status(201).json({ message: `Uploaded ${keys.length} One-Time Pre-Keys.` })
    } catch (e) {
      next(e)
    }
  }
)

router.get('/count-otpk', requireAuth, async (req, res, next) => {
  try {
    const authUser = req.user as AuthJwtPayload
    const deviceId = authUser.deviceId
    if (!deviceId) throw new ApiError(400, 'Device ID missing from session.')

    const count = await countRemainingPreKeys(deviceId)
    res.json({ count })
  } catch (e) {
    next(e)
  }
})

router.delete('/otpk', requireAuth, async (req, res, next) => {
  try {
    const authUser = req.user as AuthJwtPayload
    const deviceId = authUser.deviceId
    if (!deviceId) throw new ApiError(400, 'Device ID missing from session.')

    await prisma.preKeyPage.deleteMany({ where: { deviceId } })
    res.status(204).send()
  } catch (e) {
    next(e)
  }
})

router.get(
  '/prekey-bundle/:userId',
  requireAuth,
  zodValidate({ params: z.object({ userId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/) }) }),
  async (req, res, next) => {
    try {
      const { userId } = req.params
      const otpkMode = parseOtpkMode(req.query.otpk)

      if (otpkMode === 'consume') {
        await consumeOtpkQuota((req.user as AuthJwtPayload).id, [String(userId)])
      }

      let deviceTemplate: IDeviceTemplate | null = null
      const cacheKey = identityKey('cache:keys:bundle', String(userId))

      try {
        const cached = await redisClient.get(cacheKey)
        if (cached) {
          const templates = parseCachedDeviceTemplates(cached)
          if (templates) deviceTemplate = templates[0]!
        }
      } catch (cacheError) {
        console.error('[Cache] Redis get error in prekey-bundle:', cacheError)
      }

      if (!deviceTemplate) {
        const devices = await prisma.device.findMany({
          where: { userId: String(userId) },
          include: { preKeyBundle: true },
          orderBy: [{ lastActiveAt: 'desc' }, { createdAt: 'desc' }]
        })
        requireBundleDevice(devices)
        const templates = devices.map((device) => toDeviceTemplate(device))
        deviceTemplate = templates[0]!

        try {
          await redisClient.set(cacheKey, JSON.stringify(templates), { EX: 3600 })
        } catch (cacheError) {
          console.error('[Cache] Redis set error in prekey-bundle:', cacheError)
        }
      }

      let otpk = null
      if (otpkMode === 'read') {
        res.json(toPreKeyBundle(deviceTemplate, null))
        return
      }
      try {
        otpk = await claimOneTimePreKey(deviceTemplate.id)
      } catch (dbError) {
        console.error('[DB] Failed to consume OTPK:', dbError)
      }

      res.json(toPreKeyBundle(deviceTemplate, otpk))
    } catch (e: unknown) {
      next(e)
    }
  }
)

router.post(
  '/public-keys',
  requireAuth,
  generalLimiter,
  zodValidate({ body: z.object({ userIds: z.array(z.string().min(1)).max(50) }) }),
  async (req, res, next) => {
    try {
      const { userIds } = req.body

      if (!userIds || userIds.length === 0) {
        return res.json({})
      }

      const responseMap = new Map<string, Record<string, unknown>[]>()
      const missingUserIds: string[] = []

      try {
        const cacheResults = await Promise.all(
          userIds.map((uid: string) => redisClient.get(identityKey('cache:keys:public', uid)))
        )

        for (let i = 0; i < userIds.length; i++) {
          const uid = userIds[i]
          const cached = cacheResults[i]
          if (cached) {
            responseMap.set(uid, JSON.parse(cached))
          } else {
            missingUserIds.push(uid)
          }
        }
      } catch (cacheError) {
        console.error('[Cache] Redis get error in public-keys:', cacheError)
        missingUserIds.push(...userIds)
      }

      if (missingUserIds.length > 0) {
        const devices = await prisma.device.findMany({
          where: { userId: { in: missingUserIds } },
          select: { id: true, userId: true, pqPublicKey: true, signingKeyV2: true }
        })

        const dbResults = new Map<string, Record<string, unknown>[]>()
        for (const uid of missingUserIds) {
          dbResults.set(uid, [])
        }

        for (const device of devices) {
          const bundle = toPublicDeviceBundle(device)

          const arr = dbResults.get(device.userId) || []
          arr.push(bundle)
          dbResults.set(device.userId, arr)
        }

        try {
          await Promise.all(
            Array.from(dbResults.entries()).map(([uid, data]) =>
              redisClient.set(identityKey('cache:keys:public', uid), JSON.stringify(data), {
                EX: 3600
              })
            )
          )
        } catch (cacheError) {
          console.error('[Cache] Redis set error in public-keys:', cacheError)
        }

        for (const [uid, data] of dbResults.entries()) {
          responseMap.set(uid, data)
        }
      }

      res.json(Object.fromEntries(responseMap))
    } catch (e) {
      next(e)
    }
  }
)

router.post(
  '/prekey-bundles',
  requireAuth,
  generalLimiter,
  zodValidate({ body: z.object({ userIds: z.array(z.string().min(1)).max(50) }) }),
  async (req, res, next) => {
    try {
      const { userIds } = req.body

      if (!userIds || userIds.length === 0) {
        return res.json({})
      }

      await consumeOtpkQuota((req.user as AuthJwtPayload).id, userIds)

      const responseMap = new Map<string, Record<string, unknown>[]>()
      for (const uid of userIds) {
        responseMap.set(uid, [])
      }

      const missingUserIds: string[] = []
      try {
        const cacheResults = await Promise.all(
          userIds.map((uid: string) => redisClient.get(identityKey('cache:keys:bundle', uid)))
        )

        for (let i = 0; i < userIds.length; i++) {
          const uid = userIds[i]
          const cached = cacheResults[i]
          const templates = cached ? parseCachedDeviceTemplates(cached) : null
          if (templates) {
            responseMap.set(uid, templates as unknown as Record<string, unknown>[])
          } else {
            missingUserIds.push(uid)
          }
        }
      } catch (cacheError) {
        console.error('[Cache] Redis get error in prekey-bundles:', cacheError)
        missingUserIds.push(...userIds)
      }

      if (missingUserIds.length > 0) {
        const devices = await prisma.device.findMany({
          where: { userId: { in: missingUserIds } },
          include: { preKeyBundle: true },
          orderBy: [{ lastActiveAt: 'desc' }, { createdAt: 'desc' }]
        })

        const userTemplates = new Map<string, IDeviceTemplate[]>()
        for (const device of devices) {
          const template = toDeviceTemplate(device)
          const arr = userTemplates.get(device.userId) ?? []
          arr.push(template)
          userTemplates.set(device.userId, arr)
        }

        const cacheWrites: Array<Promise<unknown>> = []
        for (const [uid, templates] of userTemplates.entries()) {
          responseMap.set(uid, templates as unknown as Record<string, unknown>[])
          cacheWrites.push(
            redisClient.set(identityKey('cache:keys:bundle', uid), JSON.stringify(templates), {
              EX: 3600
            })
          )
        }
        await Promise.all(cacheWrites)
      }

      const finalResults = new Map<string, IPreKeyBundle[]>()
      for (const [uid, templates] of responseMap.entries()) {
        const userBundles: IPreKeyBundle[] = []

        for (const template of templates as unknown as IDeviceTemplate[]) {
          let otpk = null
          try {
            otpk = await claimOneTimePreKey(template.id)
          } catch (error) {
            console.warn(
              '[PreKeys] OTPK consume failed; serving a bundle without a one-time prekey:',
              error instanceof Error ? error.message : String(error)
            )
          }

          userBundles.push(toPreKeyBundle(template, otpk))
        }
        finalResults.set(uid, userBundles)
      }

      res.json(Object.fromEntries(finalResults))
    } catch (e: unknown) {
      next(e)
    }
  }
)

router.get(
  '/initial-session/:conversationId/:sessionId',
  requireAuth,
  zodValidate({ params: z.object({ conversationId: z.string(), sessionId: z.string() }) }),
  async (req, res, next) => {
    try {
      if (!req.user) throw new ApiError(401, 'Authentication required.')

      const authUser = req.user as AuthJwtPayload
      const deviceId = authUser.deviceId
      if (!deviceId) throw new ApiError(400, 'Device ID missing from session.')

      const conversationId = String(req.params.conversationId)
      const sessionId = String(req.params.sessionId)

      const keyRecord = await prisma.sessionKey.findFirst({
        where: { conversationId, sessionId, deviceId }
      })

      if (!keyRecord || !keyRecord.initiatorCiphertexts) {
        return res.status(404).json({ error: 'Initial session data not found for this device.' })
      }

      const initiatorRecord = await prisma.sessionKey.findFirst({
        where: { conversationId, sessionId, isInitiator: true },
        include: { device: { select: { id: true, signingKeyV2: true } } }
      })

      if (!initiatorRecord?.device?.signingKeyV2) {
        return res.status(404).json({ error: "Initiator's signing key could not be found." })
      }

      res.json({
        encryptedKey:
          Buffer.isBuffer(keyRecord.encryptedKey) || keyRecord.encryptedKey instanceof Uint8Array
            ? Buffer.from(keyRecord.encryptedKey).toString('base64url')
            : String(keyRecord.encryptedKey),
        initiatorCiphertextsStr: Buffer.from(keyRecord.initiatorCiphertexts!).toString('base64url'),
        initiatorSigningKeyV2: Buffer.from(initiatorRecord.device.signingKeyV2).toString(
          'base64url'
        )
      })
    } catch (e) {
      next(e)
    }
  }
)

interface TurnResponse {
  iceServers?: Array<{ urls: string | string[]; username?: string; credential?: string }>
}

function operatorStunServers(): string[] {
  return (process.env.ICE_STUN_URLS || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

const withOperatorStun = (
  stun: string[]
): { iceServers: Array<{ urls: string }>; stunOnly: true } => ({
  iceServers: stun.map((urls) => ({ urls })),
  stunOnly: true
})

const CLOUDFLARE_TURN_TTL_SECONDS = 86_400

router.get('/turn', requireAuth, async (req, res): Promise<unknown> => {
  const stun = operatorStunServers()
  try {
    const turnUrls = parseTurnUrls(process.env.TURN_URLS)
    const turnSecret = process.env.TURN_STATIC_AUTH_SECRET
    if (isCoturnConfigured(turnSecret, turnUrls)) {
      const credential = mintTurnCredential({
        secret: turnSecret as string,
        identityTag: identityTag((req.user as AuthJwtPayload).id),
        ttlSeconds: process.env.TURN_TTL ? Number(process.env.TURN_TTL) : undefined
      })
      const iceServers: Array<TurnIceServer | { urls: string }> = buildTurnIceServers(
        turnUrls,
        credential
      )
      for (const urls of stun) iceServers.push({ urls })
      return res.json({ iceServers, expiresAt: credential.expiresAt })
    }

    const { env } = await import('../config.js')
    if (!env.cfAccountId || !env.cfTurnKeyId || !env.cfTurnApiToken) {
      if (stun.length > 0) {
        console.warn(
          '[TURN] Cloudflare TURN is not configured — using only the operator STUN (ICE_STUN_URLS).'
        )
        return res.json(withOperatorStun(stun))
      }
      console.error(
        '[TURN] No TURN (Cloudflare) and no operator STUN (ICE_STUN_URLS) — rejecting with 503, with no fallback to third-party STUN.'
      )
      return res.status(503).json({ error: 'TURN_NOT_CONFIGURED', iceServers: [] })
    }

    const url = `https://rtc.live.cloudflare.com/v1/turn/keys/${env.cfTurnKeyId}/credentials/generate-ice-servers`
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.cfTurnApiToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ ttl: CLOUDFLARE_TURN_TTL_SECONDS }),
      signal: AbortSignal.timeout(5000)
    })

    if (!response.ok) {
      console.error(`[TURN] Cloudflare credentials API failed: HTTP ${response.status}`)
      if (stun.length > 0) return res.json(withOperatorStun(stun))
      return res.status(502).json({ error: 'TURN_UNAVAILABLE', iceServers: [] })
    }

    const data = (await response.json()) as TurnResponse
    if (data.iceServers && data.iceServers.length > 0) {
      return res.json({
        iceServers: data.iceServers,
        expiresAt: Math.floor(Date.now() / 1000) + CLOUDFLARE_TURN_TTL_SECONDS
      })
    }

    console.error(
      '[TURN] Cloudflare returned no iceServers — rejecting (no third-party STUN fallback).'
    )
    if (stun.length > 0) return res.json(withOperatorStun(stun))
    return res.status(502).json({ error: 'TURN_UNAVAILABLE', iceServers: [] })
  } catch (error) {
    console.error('[TURN] Failed to fetch credentials:', error)
    if (stun.length > 0) return res.json(withOperatorStun(stun))
    return res.status(502).json({ error: 'TURN_UNAVAILABLE', iceServers: [] })
  }
})

export default router
