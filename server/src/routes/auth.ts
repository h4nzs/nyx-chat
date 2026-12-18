// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { consumeRefreshToken, type RefreshConsumeDb } from '../utils/refreshConsume.js'
import { Router, Response, CookieOptions, Request } from 'express'
import { prisma } from '../lib/prisma.js'
import { hashPassword, verifyPassword } from '../utils/password.js'
import { ApiError } from '../utils/errors.js'
import { sanitizeForLog } from '../utils/logger.js'
import {
  newJti,
  refreshExpiryDate,
  signAccessToken,
  signRefreshToken,
  verifyTypedToken,
  signTransportTicket
} from '../utils/jwt.js'
import { z } from 'zod'
import { zodValidate } from '../utils/validate.js'
import {
  authCookieOptions,
  clearAuthCookies,
  isEphemeralGuestSubject,
  revokeFamily
} from '../utils/sessionUtils.js'
import {
  classifyRefreshReplay,
  loadLiveRefreshTip,
  refreshReplayGraceMs,
  sessionEndedError,
  type RefreshReplayDb
} from '../utils/refreshReplay.js'
import { powRateKey, resolvePowIdentity } from '../utils/powIdentity.js'
import { cfAwareClientIp } from '../utils/clientIp.js'
import { env } from '../config.js'
import { requireAuth } from '../middleware/auth.js'
import { authLimiter, burnerLimiter } from '../middleware/rateLimiter.js'
import { markPirSnapshotDirty } from '../pir/dirty.js'
import { getSodium } from '../lib/sodium.js'
import { invalidateActiveDeviceCache } from '../utils/redisResilience.js'
import {
  deviceInstallationTag,
  generateShareId,
  identifierLookupCandidates,
  openAtRest,
  pepperedIdentifier,
  sealAtRest
} from '../utils/atRestSecrets.js'
import { consumeRecoveryNonce } from '../utils/recoveryNonce.js'
import { ensureUserShareId } from '../utils/userShareId.js'
import {
  LINK_TOKEN_PATTERN,
  claimPendingApproval,
  finishPendingApproval,
  releasePendingApproval,
  consumeLinkToken,
  createPendingLink,
  denyPendingLink,
  getApprovedDeviceId,
  getLinkState,
  readPendingLink,
  takeApprovedLink,
  type LinkingSealer,
  type LinkingStore
} from '../utils/deviceLinking.js'
import { hasHistoryIntent, markHistoryIntent, readHistoryState } from '../utils/linkHistory.js'
import { identityKey, identityTag } from '../utils/redisIdentity.js'
import { enforceRegistrationBurst, mayWaiveAttestation } from '../utils/registrationGuard.js'
import { isUsernameTombstoned, lockUsername } from '../utils/deletedAccount.js'
import { planDeviceLogoutKick } from '../utils/logoutKick.js'
import { revokeUserTokens } from '../utils/authGate.js'
import { revokeConversationTokens } from '../utils/routingIdentity.js'
import { ATTESTATION_REGISTRATION, OHTTP_OPS, incCounter } from '../utils/metrics.js'
import { OHTTP_TOKEN_TTL_SEC, signOhttpToken } from '../utils/ohttpToken.js'
import { isOhttpEnabled } from '../ohttp/config.js'
import { dayBucket, deviceActivityBucket } from '../utils/temporalBucket.js'
import { nanoid } from 'nanoid'
import argon2 from 'argon2'
import crypto from 'crypto'
import { generateRegistrationOptions } from '@simplewebauthn/server'
import { isoBase64URL } from '@simplewebauthn/server/helpers'
import {
  KT_KEY_VERSION_RECOVERY,
  KT_KEY_VERSION_REGISTRATION,
  publishKeyTransparencyEntry
} from '../utils/keyTransparency.js'
import { identityKeysChanged, publishIdentityKeyChange } from '../utils/ktIdentityLog.js'
import { searchOprfIndexForIdentifier } from '../utils/searchOprf.js'
import {
  attestationPolicyFromEnv,
  attestationReasonCode,
  consumeAttestationChallenge,
  storeAttestationChallenge,
  verifyNewAccountAttestation
} from '../utils/webauthnAttestation.js'
import { Buffer } from 'buffer'
import { redisClient } from '../lib/redis.js'
import { TransportOpCode, ML_DSA_65_PUBLIC_KEY_BYTES, PQ_V2_DOMAINS } from '@nyx/shared'
import { verifyMlDsaSignature } from '../utils/mlDsa.js'
import { sendJsonToUser } from '../network/redisBridge.js'

export function indexDeviceFingerprint(raw?: string | string[]): string | undefined {
  const value = typeof raw === 'string' ? raw.trim() : ''
  return value ? pepperedIdentifier(value) : undefined
}

export function isDeviceBindingProven(
  device: { fingerprint?: string | null; installationTag?: string | null },
  fingerprint: string | undefined,
  installationId: string | undefined
): boolean {
  const anchorMatches =
    !!device.installationTag &&
    !!installationId &&
    device.installationTag === deviceInstallationTag(installationId)
  if (anchorMatches) return true
  if (device.fingerprint) return !!fingerprint && device.fingerprint === fingerprint
  if (device.installationTag) return false
  return true
}

function getGenericDeviceName(userAgent?: string | string[]): string {
  if (!userAgent) return 'Unknown Device'
  const ua = String(userAgent)
  if (ua.includes('Windows')) return 'Windows Device'
  if (ua.includes('Android')) return 'Android Device'
  if (ua.includes('iPhone') || ua.includes('iPad')) return 'iOS Device'
  if (ua.includes('Mac OS')) return 'Mac Device'
  if (ua.includes('Linux')) return 'Linux Device'
  return 'Web Browser Session'
}

const router: Router = Router()

router.get('/transport-ticket', requireAuth, (req, res) => {
  if (!req.user || !req.deviceId) {
    throw new ApiError(401, 'Session incomplete for ticket issuance')
  }

  const ticket = signTransportTicket({
    id: req.user.id,
    deviceId: req.deviceId
  })

  res.json({ ticket })
})

const rpName = 'NYX'
const rpID = env.webauthnRpID
const expectedOrigin = env.webauthnOrigins

export function setAuthCookies(
  res: Response,
  { access, refresh }: { access: string; refresh: string }
) {
  const cookieOptions: CookieOptions = authCookieOptions()
  res.cookie('at', access, { ...cookieOptions, maxAge: 1000 * 60 * 15 })
  res.cookie('rt', refresh, { ...cookieOptions, maxAge: 1000 * 60 * 60 * 24 * 30 })
}

export async function issueTokens(
  user: { id: string; role?: string },
  deviceId: string,
  req: Request,
  familyId?: string
) {
  const accessJti = newJti()
  const access = signAccessToken({ id: user.id, role: user.role, deviceId, jti: accessJti })
  const refreshJti = newJti()
  const refresh = signRefreshToken({ sub: user.id, jti: refreshJti, deviceId })
  const tokenFamilyId = familyId || crypto.randomUUID()

  // GUEST (burner) rows are ephemeral and do not exist in User/Device, so their
  // refresh token is never persisted: the FK would reject it. An empty deviceId
  // (recovery login without local keys) has the same limit.
  if (user.role !== 'GUEST' && deviceId) {
    await prisma.refreshToken.deleteMany({
      where: {
        device: { userId: user.id }
      }
    })

    await prisma.refreshToken.create({
      data: { jti: refreshJti, deviceId, familyId: tokenFamilyId, expiresAt: refreshExpiryDate() }
    })

    let deviceChanged = true
    try {
      const activeDeviceKey = identityKey('active_device', user.id)
      const prevDevice = await redisClient.get(activeDeviceKey)
      deviceChanged = prevDevice !== deviceId
      if (prevDevice !== deviceId) {
        await redisClient.setEx(activeDeviceKey, 86400 * 30, deviceId)
        await invalidateActiveDeviceCache(user.id, redisClient)
      } else {
        await redisClient.setEx(activeDeviceKey, 86400 * 30, deviceId)
      }
    } catch (redisErr) {
      console.error('[Redis] Failed to set active device cache:', redisErr)
    }

    if (deviceChanged) {
      await revokeConversationTokens(prisma, user.id).catch((e: unknown) => {
        console.error('[Auth] failed to bump conversation token epochs on new device:', e)
        return 0
      })
    }

    try {
      await prisma.user.updateMany({
        where: { id: user.id, lastActiveDay: { lt: dayBucket() } },
        data: { lastActiveDay: dayBucket() }
      })
    } catch (activeErr) {
      console.warn('[Auth] Failed to update lastActiveDay:', activeErr)
    }
  }

  return { access, refresh, familyId: tokenFamilyId }
}

async function verifyTurnstileToken(token: string): Promise<boolean> {
  if (env.nodeEnv !== 'production' && !process.env.TURNSTILE_SECRET_KEY) return true
  if (!token) return false

  const verify = async (secret: string) => {
    const formData = new FormData()
    formData.append('secret', secret)
    formData.append('response', token)
    try {
      const result = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        body: formData,
        signal: AbortSignal.timeout(5000)
      })
      const outcome = (await result.json()) as { success: boolean }
      return outcome.success
    } catch {
      return false
    }
  }

  const ok = await verify(process.env.TURNSTILE_SECRET_KEY || '')
  if (ok) return true

  if (env.nodeEnv !== 'production') {
    // Turnstile's dummy SECRET key (the 23-char `...AA` value is the sitekey).
    return await verify('1x0000000000000000000000000000000AA')
  }

  return false
}

const isValidBase64Url = (str: string, expectedBytes?: number) => {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(str)) return false
  if (expectedBytes) {
    try {
      const buf = Buffer.from(str, 'base64url')
      if (buf.byteLength !== expectedBytes) return false
    } catch {
      return false
    }
  }
  return true
}

const validateKey = (expectedBytes?: number) =>
  z.string().refine((val) => isValidBase64Url(val, expectedBytes), {
    message: `Invalid key format or length (expected ${expectedBytes || 'valid base64url'})`
  })

let dummyPasswordHash: Promise<string> | null = null
function getDummyPasswordHash(): Promise<string> {
  dummyPasswordHash ??= hashPassword(crypto.randomBytes(32).toString('hex'))
  return dummyPasswordHash
}

router.post('/register/attestation-options', authLimiter, async (_req, res, next) => {
  try {
    const options = await generateRegistrationOptions({
      rpName,
      rpID,
      userID: crypto.randomBytes(32),
      userName: `nyx-new-account-${crypto.randomBytes(4).toString('hex')}`,
      attestationType: 'direct',
      excludeCredentials: [],
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'required',
        authenticatorAttachment: 'platform'
      }
    })

    await storeAttestationChallenge(redisClient, options.challenge)
    res.json(options)
  } catch (e) {
    next(e)
  }
})

router.post(
  '/register',
  authLimiter,
  zodValidate({
    body: z.object({
      usernameHash: z.string().min(10),
      password: z.string().min(8).max(128),
      encryptedProfile: z.string().optional(),
      pqPublicKey: validateKey(1216),
      signingKeyV2: validateKey(ML_DSA_65_PUBLIC_KEY_BYTES),
      encryptedPrivateKeys: z.string().optional(),
      deviceName: z.string().optional(),
      turnstileToken: z.string().optional(),
      attestation: z
        .object({
          challenge: z.string().min(1).max(256),
          response: z.unknown()
        })
        .optional(),
      attestationUnavailable: z.boolean().optional()
    })
  }),
  async (req, res, next) => {
    try {
      const {
        usernameHash,
        password,
        encryptedProfile,
        pqPublicKey,
        signingKeyV2,
        encryptedPrivateKeys,
        deviceName,
        turnstileToken
      } = req.body

      const isHuman = await verifyTurnstileToken(turnstileToken || '')
      if (!isHuman) throw new ApiError(400, 'Bot detected. Please try again or reload page.')

      const existingUser = await prisma.user.findFirst({
        where: { usernameHash: { in: identifierLookupCandidates(usernameHash) } },
        select: { id: true }
      })
      if (existingUser) throw new ApiError(409, 'Username already taken (Hash Collision).')

      if (await isUsernameTombstoned(prisma, pepperedIdentifier(usernameHash))) {
        throw new ApiError(409, 'USERNAME_RECENTLY_DELETED')
      }

      const passwordHash = await hashPassword(password)

      const fingerprint = indexDeviceFingerprint(req.headers['x-nyx-fingerprint'])
      const _iid = req.headers['x-nyx-installation-id']
      const installationId = typeof _iid === 'string' ? _iid : undefined

      const burst = await enforceRegistrationBurst({ ip: cfAwareClientIp(req), installationId })

      const attestationRequired =
        process.env.ABUSE_REQUIRE_ATTESTATION === 'on' || burst.requireAttestation
      const attestationWaivable = mayWaiveAttestation(process.env, {
        requestedByBurst: burst.requireAttestation
      })
      let attestedCredential: {
        credentialId: string
        publicKey: Uint8Array<ArrayBuffer>
        counter: number
        deviceType: string
        backedUp: boolean
        tier: string
      } | null = null

      if (attestationRequired) {
        const proof = req.body.attestation as { challenge: string; response: unknown } | undefined
        if (!proof) {
          if (attestationWaivable && req.body.attestationUnavailable === true) {
            incCounter(ATTESTATION_REGISTRATION, {
              result: 'unattested',
              reason: 'no_authenticator'
            })
            console.warn(
              '[WS-H] New account created WITHOUT attestation: device has no authenticator (ABUSE_ATTESTATION_ALLOW_UNATTESTED=on). isVerified=false.'
            )
          } else {
            incCounter(ATTESTATION_REGISTRATION, { result: 'missing', reason: 'none' })
            throw new ApiError(428, 'ATTESTATION_REQUIRED')
          }
        } else {
          const challengeAlive = await consumeAttestationChallenge(redisClient, proof.challenge)
          if (!challengeAlive) {
            incCounter(ATTESTATION_REGISTRATION, { result: 'challenge_invalid', reason: 'none' })
            throw new ApiError(403, 'ATTESTATION_CHALLENGE_INVALID')
          }

          let verification
          try {
            verification = await verifyNewAccountAttestation({
              response: proof.response,
              expectedChallenge: proof.challenge,
              expectedOrigin,
              expectedRPID: rpID,
              policy: attestationPolicyFromEnv()
            })
          } catch (verifyErr) {
            console.warn('[WS-H] New-account attestation is invalid:', verifyErr)
            incCounter(ATTESTATION_REGISTRATION, { result: 'malformed', reason: 'none' })
            throw new ApiError(403, 'ATTESTATION_INVALID')
          }

          if (
            !verification.verified ||
            !verification.credentialId ||
            !verification.credentialPublicKey
          ) {
            console.warn('[WS-H] New-account attestation rejected:', {
              reason: verification.reason ?? 'UNKNOWN',
              tier: verification.tier,
              aaguid: verification.aaguid ?? 'none',
              deviceType: verification.credentialDeviceType ?? 'unknown',
              backedUp: verification.credentialBackedUp
            })
            incCounter(ATTESTATION_REGISTRATION, {
              result: 'rejected',
              reason: attestationReasonCode(verification.reason)
            })
            throw new ApiError(403, `ATTESTATION_REJECTED: ${verification.reason ?? 'UNKNOWN'}`)
          }

          incCounter(ATTESTATION_REGISTRATION, { result: 'accepted', reason: 'none' })

          attestedCredential = {
            credentialId: verification.credentialId,
            publicKey: verification.credentialPublicKey,
            counter: verification.counter,
            deviceType: verification.credentialDeviceType ?? 'singleDevice',
            backedUp: verification.credentialBackedUp,
            tier: verification.tier
          }
        }
      }

      const user = await prisma.$transaction(async (tx) => {
        await lockUsername(tx, pepperedIdentifier(usernameHash))
        if (await isUsernameTombstoned(tx, pepperedIdentifier(usernameHash))) {
          throw new ApiError(409, 'USERNAME_RECENTLY_DELETED')
        }
        return tx.user.create({
          data: {
            usernameHash: pepperedIdentifier(usernameHash),
            oprfIndex: searchOprfIndexForIdentifier(usernameHash),
            shareId: generateShareId(),
            passwordHash,
            lastActiveDay: dayBucket(),
            encryptedProfile,
            isVerified: attestedCredential?.tier === 'hardware',
            authenticators: attestedCredential
              ? {
                  create: [
                    {
                      id: nanoid(),
                      credentialID: attestedCredential.credentialId,
                      credentialPublicKey: isoBase64URL.fromBuffer(attestedCredential.publicKey),
                      counter: BigInt(attestedCredential.counter),
                      credentialDeviceType: attestedCredential.deviceType,
                      credentialBackedUp: attestedCredential.backedUp
                    }
                  ]
                }
              : undefined,
            devices: {
              create: {
                pqPublicKey: Buffer.from(pqPublicKey, 'base64url'),
                signingKeyV2: Buffer.from(signingKeyV2, 'base64url'),
                encryptedPrivateKey: encryptedPrivateKeys
                  ? Buffer.from(encryptedPrivateKeys, 'utf8')
                  : null,
                nameSealed: await sealAtRest(deviceName || 'Primary Device'),
                fingerprint: fingerprint || null,
                installationTag: installationId ? deviceInstallationTag(installationId) : null
              }
            }
          },
          include: {
            devices: true
          }
        })
      })

      const device = user.devices[0]
      if (!device) throw new ApiError(500, 'Registration succeeded but device was not created.')
      const deviceId = device.id

      void markPirSnapshotDirty('register')

      void publishKeyTransparencyEntry({
        usernameHash,
        pqIdentityKey: Buffer.from(pqPublicKey, 'base64url'),
        signingKeyV2: Buffer.from(signingKeyV2, 'base64url'),
        keyVersion: KT_KEY_VERSION_REGISTRATION,
        updatedAtDay: Math.floor(dayBucket().getTime() / 86_400_000)
      })
      const tokens = await issueTokens(user, deviceId, req)
      setAuthCookies(res, tokens)

      res.status(201).json({
        message: 'Registration successful.',
        user: {
          id: user.id,
          usernameHash: user.usernameHash,
          shareId: user.shareId,
          encryptedProfile: user.encryptedProfile,
          isVerified: user.isVerified
        },
        accessToken: tokens.access,
        deviceId,
        needVerification: false,
        attestationTier: attestedCredential?.tier ?? null
      })
    } catch (e: unknown) {
      if (
        typeof e === 'object' &&
        e !== null &&
        'code' in e &&
        (e as Record<string, unknown>).code === 'P2002'
      ) {
        return next(new ApiError(409, 'Username already taken.'))
      }
      next(e)
    }
  }
)

router.post(
  '/login',
  authLimiter,
  zodValidate({
    body: z.object({
      usernameHash: z.string().min(10),
      password: z.string().min(8),
      pqPublicKey: validateKey(1216).optional(),
      signingKeyV2: validateKey(ML_DSA_65_PUBLIC_KEY_BYTES).optional(),
      encryptedPrivateKey: z.string().optional(),
      deviceName: z.string().optional(),
      deviceId: z.string().optional()
    })
  }),
  async (req, res, next) => {
    try {
      const { usernameHash, password, pqPublicKey, signingKeyV2, encryptedPrivateKey, deviceName } =
        req.body
      const explicitDeviceId = req.body.deviceId
      const fingerprint = indexDeviceFingerprint(req.headers['x-nyx-fingerprint'])
      const _iid = req.headers['x-nyx-installation-id']
      const installationId = typeof _iid === 'string' ? _iid : undefined

      const user = await prisma.user.findFirst({
        where: { usernameHash: { in: identifierLookupCandidates(usernameHash) } },
        include: {
          devices: { orderBy: [{ lastActiveAt: 'desc' }, { createdAt: 'desc' }] }
        }
      })

      if (!user) {
        await verifyPassword(password, await getDummyPasswordHash()).catch(() => false)
        throw new ApiError(401, 'Invalid credentials')
      }
      if (user.bannedAt)
        return res.status(403).json({
          error: 'ACCESS DENIED: Your account has been suspended.',
          reason: user.banReason
        })

      const ok = await verifyPassword(password, user.passwordHash)
      if (!ok) throw new ApiError(401, 'Invalid credentials')

      const oprfIndex = searchOprfIndexForIdentifier(usernameHash)
      if (oprfIndex && oprfIndex !== user.oprfIndex) {
        try {
          await prisma.user.update({ where: { id: user.id }, data: { oprfIndex } })
          console.info('[OPRF] oprfIndex refreshed on login')
          void markPirSnapshotDirty('login-oprf-index')
        } catch (error) {
          console.warn('[OPRF] failed to refresh oprfIndex on login:', error)
        }
      }

      let activeDeviceId = ''
      let activeEncryptedPrivateKey = ''
      let identityChanged = false

      if (pqPublicKey && signingKeyV2 && encryptedPrivateKey) {
        const submittedPq = Buffer.from(pqPublicKey, 'base64url')
        const submittedSigning = Buffer.from(signingKeyV2, 'base64url')
        let device = null

        if (explicitDeviceId) {
          device = await prisma.device.findFirst({
            where: { id: explicitDeviceId, userId: user.id }
          })
        }

        if (!device) {
          device = await prisma.device.findFirst({
            where: {
              userId: user.id,
              pqPublicKey: submittedPq
            }
          })
        }

        const previousIdentity = device
          ? { pqPublicKey: device.pqPublicKey, signingKeyV2: device.signingKeyV2 }
          : null

        // A password alone must not replace an existing device's identity keys;
        // rotation needs proof from the old key (recovery flow).
        if (
          device &&
          identityKeysChanged(previousIdentity, {
            pqIdentityKey: submittedPq,
            signingKeyV2: submittedSigning
          })
        ) {
          throw new ApiError(
            409,
            'DEVICE_KEY_MISMATCH: device identity keys cannot be replaced at login.'
          )
        }

        if (device) {
          if (!isDeviceBindingProven(device, fingerprint, installationId)) {
            console.warn(
              `[Security] Device binding mismatch for device ${sanitizeForLog(device.id)} at login. Forcing recovery flow.`
            )
            throw new ApiError(403, 'IDENTITY_RECOVERY_REQUIRED')
          }
          device = await prisma.device.update({
            where: { id: device.id },
            data: {
              lastActiveAt: deviceActivityBucket(),
              fingerprint: fingerprint || device.fingerprint,
              installationTag: installationId
                ? deviceInstallationTag(installationId)
                : device.installationTag,
              pqPublicKey: submittedPq,
              signingKeyV2: submittedSigning,
              encryptedPrivateKey: Buffer.from(encryptedPrivateKey, 'utf8'),
              nameSealed: await sealAtRest(
                deviceName || getGenericDeviceName(req.headers['user-agent'])
              )
            }
          })
        } else {
          if (user.devices.length > 0) {
            throw new ApiError(403, 'IDENTITY_RECOVERY_REQUIRED')
          }
          device = await prisma.device.create({
            data: {
              userId: user.id,
              pqPublicKey: submittedPq,
              signingKeyV2: submittedSigning,
              encryptedPrivateKey: Buffer.from(encryptedPrivateKey, 'utf8'),
              nameSealed: await sealAtRest(
                deviceName || getGenericDeviceName(req.headers['user-agent'])
              ),
              fingerprint: fingerprint || null,
              installationTag: installationId ? deviceInstallationTag(installationId) : null
            }
          })
        }
        activeDeviceId = device.id
        activeEncryptedPrivateKey = device.encryptedPrivateKey
          ? Buffer.from(device.encryptedPrivateKey).toString('utf8')
          : ''

        identityChanged = identityKeysChanged(previousIdentity, {
          pqIdentityKey: submittedPq,
          signingKeyV2: submittedSigning
        })
        if (!previousIdentity || identityChanged) {
          void markPirSnapshotDirty('login-device')
        }

        if (identityChanged) {
          void publishIdentityKeyChange({
            userId: user.id,
            usernameHash,
            pqIdentityKey: submittedPq,
            signingKeyV2: submittedSigning
          })
        }
      } else {
        if (explicitDeviceId) {
          const device = user.devices.find((d) => d.id === explicitDeviceId)

          if (!device) throw new ApiError(404, 'Specified device not found.')
          if (!isDeviceBindingProven(device, fingerprint, installationId)) {
            console.warn(
              `[Security] Hardware/Anchor mismatch for device ${sanitizeForLog(explicitDeviceId)}. Forcing recovery flow.`
            )
            throw new ApiError(403, 'IDENTITY_RECOVERY_REQUIRED')
          }
          activeDeviceId = device.id
          activeEncryptedPrivateKey = device.encryptedPrivateKey
            ? Buffer.from(device.encryptedPrivateKey).toString('utf8')
            : ''

          await prisma.device.update({
            where: { id: device.id },
            data: {
              lastActiveAt: deviceActivityBucket(),
              fingerprint: fingerprint || device.fingerprint,
              installationTag: installationId
                ? deviceInstallationTag(installationId)
                : device.installationTag
            }
          })
        }

        if (!activeDeviceId) {
          throw new ApiError(403, 'IDENTITY_RECOVERY_REQUIRED')
        }
      }

      const safeUser = {
        id: user.id,
        usernameHash: user.usernameHash,
        shareId: await ensureUserShareId(user),
        encryptedProfile: user.encryptedProfile,
        isVerified: user.isVerified,
        role: user.role
      }

      const tokens = await issueTokens(safeUser, activeDeviceId, req)
      setAuthCookies(res, tokens)

      res.json({
        user: safeUser,
        accessToken: tokens.access,
        deviceId: activeDeviceId,
        encryptedPrivateKey: activeEncryptedPrivateKey
      })
    } catch (e) {
      next(e)
    }
  }
)

router.post('/burner', burnerLimiter, async (req, res, next) => {
  try {
    const guestId = `guest_${crypto.randomUUID()}`
    const guestDeviceId = `burner_${crypto.randomUUID()}`

    const tokens = await issueTokens({ id: guestId, role: 'GUEST' }, guestDeviceId, req)
    setAuthCookies(res, tokens)

    res.json({
      accessToken: tokens.access,
      user: {
        id: guestId,
        role: 'GUEST',
        usernameHash: 'anonymous_guest'
      },
      deviceId: guestDeviceId
    })
  } catch (e) {
    next(e)
  }
})

router.post('/refresh', async (req, res, next) => {
  try {
    const token = req.cookies?.rt
    if (!token) throw new ApiError(401, 'No refresh token')
    const payload = verifyTypedToken(token, ['refresh'])
    if (typeof payload === 'string' || !payload?.jti || !payload?.sub || !payload?.deviceId) {
      clearAuthCookies(res)
      throw new ApiError(401, 'Invalid refresh token')
    }

    let basis = await prisma.refreshToken.findUnique({ where: { jti: payload.jti } })
    if (!basis) {
      if (isEphemeralGuestSubject(payload.sub)) {
        throw new ApiError(401, 'Guest sessions are ephemeral and cannot be refreshed.')
      }
      clearAuthCookies(res)
      throw new ApiError(401, 'Refresh token not found. Please login again.')
    }

    if (basis.revokedAt || basis.replacedById) {
      const tip = await loadLiveRefreshTip(
        prisma as unknown as RefreshReplayDb,
        basis.familyId,
        basis.deviceId
      )

      const graceMs = refreshReplayGraceMs()
      const decision = classifyRefreshReplay({
        presentedId: basis.id,
        tip,
        now: Date.now(),
        graceMs
      })

      if (decision === 'benign' && tip) {
        const successor = await prisma.refreshToken.findUnique({ where: { id: tip.id } })
        if (!successor) {
          clearAuthCookies(res)
          throw sessionEndedError()
        }
        console.info(
          `[Auth] Concurrent refresh detected (token superseded within ${graceMs}ms) — continuing session.`
        )
        basis = successor
      } else if (decision === 'session_ended') {
        console.info(
          `[Auth] Refresh with token from an ended session (family already revoked) — 401 without alarm.`
        )
        clearAuthCookies(res)
        throw sessionEndedError()
      } else {
        console.warn(
          `[Security] Refresh token reuse detected! Device: ${basis.deviceId.slice(0, 8)}…, Family: ${basis.familyId}`
        )

        await revokeFamily(basis.familyId)

        clearAuthCookies(res)

        try {
          const { emitEventToUser } = await import('../network/redisBridge.js')
          await emitEventToUser(
            payload.sub,
            'force_logout',
            { reason: 'session_hijacked', deviceId: basis.deviceId },
            basis.deviceId
          )
        } catch (_e) {}

        throw new ApiError(
          401,
          'Refresh token reuse detected. All sessions in this family have been revoked for security.'
        )
      }
    }

    if (basis.expiresAt < new Date()) {
      clearAuthCookies(res)
      throw new ApiError(401, 'Refresh token expired')
    }

    const user = await prisma.user.findUnique({ where: { id: payload.sub } })
    if (!user) throw new ApiError(401, 'User not found')
    if (user.bannedAt) throw new ApiError(403, 'ACCESS DENIED: Your account has been suspended.')

    const newJtiValue = newJti()
    const access = signAccessToken({
      id: user.id,
      role: user.role,
      deviceId: basis.deviceId,
      jti: newJti()
    })
    const refresh = signRefreshToken({ sub: user.id, jti: newJtiValue, deviceId: basis.deviceId })

    const consumed = await prisma.$transaction((tx: unknown) =>
      consumeRefreshToken(tx as RefreshConsumeDb, {
        oldJti: basis.jti,
        oldId: basis.id,
        newJti: newJtiValue,
        familyId: basis.familyId,
        deviceId: basis.deviceId,
        expiresAt: refreshExpiryDate()
      })
    )
    if (!consumed) {
      throw new ApiError(409, 'Refresh token was already used. Retry the request.')
    }

    try {
      const activeDeviceKey = identityKey('active_device', user.id)
      const prevDevice = await redisClient.get(activeDeviceKey)
      if (prevDevice !== basis.deviceId) {
        await redisClient.setEx(activeDeviceKey, 86400 * 30, basis.deviceId)
        await invalidateActiveDeviceCache(user.id, redisClient)
      } else {
        await redisClient.setEx(activeDeviceKey, 86400 * 30, basis.deviceId)
      }
    } catch (_e) {}

    try {
      await prisma.user.updateMany({
        where: { id: user.id, lastActiveDay: { lt: dayBucket() } },
        data: { lastActiveDay: dayBucket() }
      })
    } catch (activeErr) {
      console.warn('[Auth] Failed to update lastActiveDay on refresh:', activeErr)
    }

    setAuthCookies(res, { access, refresh })
    res.json({ ok: true, accessToken: access })
  } catch (e) {
    next(e)
  }
})

router.get('/recover/challenge', authLimiter, async (req, res, next) => {
  try {
    const { identifier } = req.query
    if (!identifier || typeof identifier !== 'string')
      throw new ApiError(400, 'Identifier is required.')
    const sodium = await getSodium()
    const nonce = sodium.to_hex(sodium.randombytes_buf(32))
    await redisClient.setEx(
      `recover_nonce:${identifierLookupCandidates(identifier)[0]}`,
      300,
      nonce
    )
    res.json({ nonce })
  } catch (e) {
    next(e)
  }
})

router.post(
  '/recover',
  authLimiter,
  zodValidate({
    body: z.object({
      identifier: z.string().min(10),
      newPassword: z.string().min(8),
      newEncryptedKeys: z.string(),
      pqPublicKey: validateKey(1216),
      signingKeyV2: validateKey(ML_DSA_65_PUBLIC_KEY_BYTES),
      signature: z.string().optional(),
      signatureV2: z.string().optional(),
      timestamp: z.number(),
      nonce: z.string()
    })
  }),
  async (req, res, next) => {
    try {
      const {
        identifier: usernameHash,
        newPassword,
        newEncryptedKeys,
        pqPublicKey,
        signingKeyV2,
        signatureV2,
        timestamp,
        nonce
      } = req.body

      const now = Date.now()
      if (Math.abs(now - timestamp) > 5 * 60 * 1000)
        throw new ApiError(400, 'Recovery request expired.')

      const cachedNonce = await consumeRecoveryNonce(
        { getDel: (key) => redisClient.getDel(key) },
        identifierLookupCandidates(usernameHash)
      )
      if (!cachedNonce || cachedNonce !== nonce)
        throw new ApiError(401, 'Invalid or expired recovery challenge.')

      const user = await prisma.user.findFirst({
        where: { usernameHash: { in: identifierLookupCandidates(usernameHash) } },
        include: { devices: true }
      })
      if (!user || user.devices.length === 0)
        throw new ApiError(404, 'User not found or invalid keys.')
      if (user.bannedAt) throw new ApiError(403, 'ACCESS DENIED: Your account has been suspended.')

      const { getSodium } = await import('../lib/sodium.js')
      const sodium = await getSodium()
      const messageString = `${usernameHash}:${timestamp}:${nonce}:${newPassword}:${newEncryptedKeys}:${pqPublicKey}:${signingKeyV2}`
      const messageBytes = Buffer.from(messageString, 'utf-8')
      let signatureV2Bytes: Uint8Array | null = null
      if (signatureV2) {
        try {
          signatureV2Bytes = sodium.from_base64(
            signatureV2,
            sodium.base64_variants.URLSAFE_NO_PADDING
          )
        } catch {
          throw new ApiError(400, 'Invalid v2 recovery signature encoding.')
        }
      }

      // PQ-only: recovery must be signed with ML-DSA (v2). Ed25519 v1 has no path.
      if (!signatureV2Bytes) {
        throw new ApiError(401, 'Recovery signatureV2 (ML-DSA) is required.')
      }
      let isValid = false
      for (const device of user.devices) {
        if (!device.signingKeyV2) continue
        try {
          if (
            verifyMlDsaSignature({
              signature: signatureV2Bytes,
              message: new Uint8Array(messageBytes),
              publicKey: new Uint8Array(device.signingKeyV2),
              domain: PQ_V2_DOMAINS.RECOVERY
            })
          ) {
            isValid = true
            break
          }
        } catch (e) {
          console.warn('[Auth] Recovery v2 signature verification error:', e)
        }
      }

      if (!isValid) throw new ApiError(401, 'Cryptographic signature verification failed.')

      if (!newEncryptedKeys) {
        throw new ApiError(400, 'Missing required encrypted private keys.')
      }

      const passwordHash = await hashPassword(newPassword)

      const fingerprint = indexDeviceFingerprint(req.headers['x-nyx-fingerprint'])
      const _iid = req.headers['x-nyx-installation-id']
      const installationId = typeof _iid === 'string' ? _iid : undefined

      const recoveredDeviceNameSealed = await sealAtRest('Recovered Device')
      const recoveredInstallationTag = installationId ? deviceInstallationTag(installationId) : null

      const [updatedUser, _, __, newDevice] = await prisma.$transaction([
        prisma.user.update({ where: { id: user.id }, data: { passwordHash } }),
        prisma.device.deleteMany({ where: { userId: user.id } }),
        prisma.authenticator.deleteMany({ where: { userId: user.id } }),
        prisma.device.create({
          data: {
            userId: user.id,
            pqPublicKey: Buffer.from(pqPublicKey, 'base64url'),
            signingKeyV2: Buffer.from(signingKeyV2, 'base64url'),
            encryptedPrivateKey: newEncryptedKeys ? Buffer.from(newEncryptedKeys, 'utf8') : null,
            nameSealed: recoveredDeviceNameSealed,
            fingerprint: fingerprint || null,
            installationTag: recoveredInstallationTag
          }
        })
      ])

      try {
        await Promise.all([
          redisClient.del(identityKey('cache:keys:bundle', user.id)),
          redisClient.del(identityKey('cache:keys:public', user.id))
        ])
      } catch (cacheError) {
        console.warn('[Auth] Failed to invalidate key caches after recovery:', cacheError)
      }
      void markPirSnapshotDirty('recovery')

      void publishKeyTransparencyEntry({
        usernameHash,
        pqIdentityKey: Buffer.from(pqPublicKey, 'base64url'),
        signingKeyV2: Buffer.from(signingKeyV2, 'base64url'),
        keyVersion: KT_KEY_VERSION_RECOVERY,
        updatedAtDay: Math.floor(dayBucket().getTime() / 86_400_000)
      })

      try {
        await redisClient.setEx(
          identityKey('tokens_revoked_after', user.id),
          16 * 60,
          String(Math.floor(Date.now() / 1000))
        )
      } catch (revokeErr) {
        console.warn('[Auth] Failed to set recovery revocation watermark:', revokeErr)
      }

      await revokeConversationTokens(prisma, user.id).catch((e: unknown) => {
        console.error('[recover] failed to bump conversation token epochs:', e)
        return 0
      })

      const tokens = await issueTokens(updatedUser, newDevice.id, req)
      try {
        const { emitEventToUser, sendJsonToUser } = await import('../network/redisBridge.js')
        await emitEventToUser(user.id, 'force_logout', { reason: 'account_recovered' })
        await sendJsonToUser(user.id, TransportOpCode.KICK, { reason: 'ACCOUNT_RECOVERED' })
      } catch (kickErr) {
        console.error('[Auth] Failed to kick sessions after recovery:', kickErr)
      }
      setAuthCookies(res, tokens)
      res.json({ message: 'Account recovered successfully.', accessToken: tokens.access })
    } catch (e) {
      next(e)
    }
  }
)

const linkStore: LinkingStore = {
  get: (key) => redisClient.get(key),
  setEx: (key, ttlSeconds, value) => redisClient.setEx(key, ttlSeconds, value),
  del: async (...keys) => {
    if (keys.length === 0) return 0
    return redisClient.del(keys)
  },
  getDel: (key) => redisClient.getDel(key),
  compareAndSet: async (key, expected, value, ttlSeconds) => {
    const result = await redisClient.eval(
      `local current = redis.call('GET', KEYS[1])
if current == ARGV[1] then
  redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
  return 1
end
return 0`,
      { keys: [key], arguments: [expected, value, String(ttlSeconds)] }
    )
    return Number(result) === 1
  }
}

const linkSealer: LinkingSealer = { seal: sealAtRest, open: openAtRest }

router.post(
  '/link/claim',
  authLimiter,
  zodValidate({
    body: z.object({
      token: z.string().regex(LINK_TOKEN_PATTERN),
      pqPublicKey: validateKey(1216),
      signingKeyV2: validateKey(ML_DSA_65_PUBLIC_KEY_BYTES),
      encryptedPrivateKey: z.string().min(1),
      deviceName: z.string().max(64).optional(),
      linkTag: z.string().regex(/^[A-Za-z0-9_-]{43}$/)
    })
  }),
  async (req, res, next) => {
    try {
      const { token, pqPublicKey, signingKeyV2, encryptedPrivateKey, deviceName, linkTag } =
        req.body

      const owner = await consumeLinkToken(linkStore, linkSealer, token)
      if (!owner) throw new ApiError(401, 'Invalid or expired linking token.')

      const newDeviceInstallationId =
        typeof req.headers['x-nyx-installation-id'] === 'string'
          ? req.headers['x-nyx-installation-id']
          : undefined

      const pendingId = await createPendingLink(linkStore, linkSealer, {
        userId: owner.userId,
        requestDeviceId: owner.deviceId,
        deviceName: deviceName || undefined,
        pqPublicKey,
        signingKeyV2,
        encryptedPrivateKey,
        fingerprint: indexDeviceFingerprint(req.headers['x-nyx-fingerprint']),
        installationTag: newDeviceInstallationId
          ? deviceInstallationTag(newDeviceInstallationId)
          : null,
        linkTag
      })

      try {
        await sendJsonToUser(
          owner.userId,
          TransportOpCode.KEY_SYNC,
          {
            event: 'auth:linking_request',
            data: {
              pendingId,
              deviceName: deviceName || 'New Device',
              pqPublicKey,
              signingKeyV2,
              linkToken: token,
              linkTag
            }
          },
          false,
          owner.deviceId || undefined
        )
      } catch (notifyError) {
        console.warn('[Link] Failed to send auth:linking_request:', notifyError)
      }

      res.json({ pendingId })
    } catch (e) {
      next(e)
    }
  }
)

router.get('/link/status/:pendingId', authLimiter, async (req, res, next) => {
  try {
    const pendingId = req.params.pendingId
    if (typeof pendingId !== 'string' || pendingId.length < 8)
      throw new ApiError(400, 'pendingId is required.')
    const state = await getLinkState(linkStore, pendingId)
    if (state !== 'approved') return res.json({ state, history: 'none' })

    const deviceId = await getApprovedDeviceId(linkStore, pendingId)
    let history: 'none' | 'preparing' | 'ready' = 'none'
    if (deviceId) {
      if (await readHistoryState(linkStore, linkSealer, deviceId)) {
        history = 'ready'
      } else if (await hasHistoryIntent(linkStore, deviceId)) {
        history = 'preparing'
      }
    }
    res.json({ state, history })
  } catch (e) {
    next(e)
  }
})

router.post(
  '/link/approve',
  requireAuth,
  zodValidate({
    body: z.object({
      pendingId: z.string().min(8),
      expectHistory: z.boolean().optional()
    })
  }),
  async (req, res, next) => {
    try {
      if (!req.user) throw new ApiError(401, 'Unauthorized')
      const { pendingId, expectHistory } = req.body as {
        pendingId: string
        expectHistory?: boolean
      }

      const pending = await readPendingLink(linkStore, linkSealer, pendingId)
      if (!pending) throw new ApiError(404, 'Link request not found or expired.')
      if (pending.userId !== req.user.id)
        throw new ApiError(403, 'This link request belongs to another account.')
      if ((await getLinkState(linkStore, pendingId)) !== 'pending') {
        throw new ApiError(409, 'Link request has already been handled.')
      }

      const claimed = await claimPendingApproval(linkStore, linkSealer, pendingId, req.user.id)
      if (!claimed) {
        throw new ApiError(409, 'Link request has already been handled.')
      }

      let deviceId = ''
      try {
        const device = await prisma.device.create({
          data: {
            userId: pending.userId,
            pqPublicKey: Buffer.from(pending.pqPublicKey, 'base64url'),
            signingKeyV2: Buffer.from(pending.signingKeyV2, 'base64url'),
            encryptedPrivateKey: Buffer.from(pending.encryptedPrivateKey, 'utf8'),
            nameSealed: await sealAtRest(pending.deviceName || 'Linked Device'),
            fingerprint: pending.fingerprint || null,
            installationTag: pending.installationTag || null
          }
        })
        deviceId = device.id

        const approved = await finishPendingApproval(linkStore, pendingId, deviceId)
        if (!approved) {
          await prisma.device.delete({ where: { id: deviceId } }).catch(() => {})
          throw new ApiError(409, 'Link request has already been handled.')
        }
      } catch (e) {
        await releasePendingApproval(linkStore, pendingId).catch(() => {})
        throw e
      }

      if (expectHistory) {
        await markHistoryIntent(linkStore, deviceId)
      }

      void markPirSnapshotDirty('device-link')

      try {
        const owner = await prisma.user.findUnique({
          where: { id: pending.userId },
          select: { usernameHash: true }
        })
        if (owner?.usernameHash) {
          void publishIdentityKeyChange({
            userId: pending.userId,
            usernameHash: owner.usernameHash,
            pqIdentityKey: Buffer.from(pending.pqPublicKey, 'base64url'),
            signingKeyV2: Buffer.from(pending.signingKeyV2, 'base64url')
          })
        }
      } catch (ktError) {
        console.warn('[Link] Failed to publish a KT entry for the new device:', ktError)
      }

      res.json({ ok: true, deviceId })
    } catch (e) {
      next(e)
    }
  }
)

router.post(
  '/link/deny',
  requireAuth,
  zodValidate({
    body: z.object({ pendingId: z.string().min(8) })
  }),
  async (req, res, next) => {
    try {
      if (!req.user) throw new ApiError(401, 'Unauthorized')
      const { pendingId } = req.body
      const pending = await readPendingLink(linkStore, linkSealer, pendingId)
      if (!pending) throw new ApiError(404, 'Link request not found or expired.')
      if (pending.userId !== req.user.id)
        throw new ApiError(403, 'This link request belongs to another account.')
      await denyPendingLink(linkStore, pendingId)
      res.json({ ok: true })
    } catch (e) {
      next(e)
    }
  }
)

router.post(
  '/link/complete',
  authLimiter,
  zodValidate({
    body: z.object({ pendingId: z.string().min(8), password: z.string().min(1) })
  }),
  async (req, res, next) => {
    try {
      const { pendingId, password } = req.body

      if ((await getLinkState(linkStore, pendingId)) !== 'approved') {
        throw new ApiError(409, 'Link request is not approved or has expired.')
      }
      const pending = await readPendingLink(linkStore, linkSealer, pendingId)
      if (!pending) throw new ApiError(409, 'Link request is not approved or has expired.')

      const user = await prisma.user.findUnique({
        where: { id: pending.userId },
        select: { usernameHash: true, bannedAt: true, passwordHash: true }
      })
      if (!user) throw new ApiError(404, 'Account not found.')
      if (user.bannedAt) throw new ApiError(403, 'ACCESS DENIED: Your account has been suspended.')
      if (!(await verifyPassword(password, user.passwordHash))) {
        throw new ApiError(401, 'Invalid credentials')
      }

      const taken = await takeApprovedLink(linkStore, linkSealer, pendingId)
      if (!taken) throw new ApiError(409, 'Link request is not approved or has expired.')

      res.json({ deviceId: taken.deviceId, usernameHash: user.usernameHash })
    } catch (e) {
      next(e)
    }
  }
)

router.post('/logout-all', requireAuth, async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Unauthorized')
    await revokeUserTokens(redisClient, req.user.id)
    const userDevices = await prisma.device.findMany({
      where: { userId: req.user.id },
      select: { id: true }
    })
    const deviceIds = userDevices.map((d) => d.id)

    const tokensToRevoke = await prisma.refreshToken.findMany({
      where: { deviceId: { in: deviceIds }, revokedAt: null },
      select: { jti: true, expiresAt: true }
    })

    const updated = await prisma.refreshToken.updateMany({
      where: { deviceId: { in: deviceIds }, revokedAt: null },
      data: { revokedAt: new Date() }
    })

    await revokeConversationTokens(prisma, req.user.id).catch((e: unknown) => {
      console.error('[logout-all] failed to bump conversation token epochs:', e)
      return 0
    })

    await Promise.all(
      tokensToRevoke.map(async (t) => {
        const expiresIn = Math.floor((new Date(t.expiresAt).getTime() - Date.now()) / 1000)
        if (expiresIn > 0) {
          await redisClient.setEx(`revoked_jti:${t.jti}`, expiresIn, '1').catch(() => {})
        }
      })
    )

    clearAuthCookies(res)

    try {
      await redisClient.del(identityKey('active_device', req.user.id))
      await invalidateActiveDeviceCache(req.user.id, redisClient)
    } catch (_re) {}

    try {
      const { emitEventToUser, sendJsonToUser } = await import('../network/redisBridge.js')
      await emitEventToUser(req.user.id, 'force_logout', { reason: 'logout_all' })
      await sendJsonToUser(req.user.id, TransportOpCode.KICK, { reason: 'LOGOUT_ALL' })
    } catch (err) {
      console.error('[Auth] Failed to send KICK/force_logout for logout-all:', err)
    }

    res.json({ message: `All ${updated.count} sessions terminated.` })
  } catch (e) {
    next(e)
  }
})

router.post('/ohttp-token', authLimiter, requireAuth, (req, res) => {
  if (!isOhttpEnabled()) {
    incCounter(OHTTP_OPS, { route: 'token', result: 'denied' })
    res.status(404).json({ error: 'Not found' })
    return
  }
  if (!req.user?.id) {
    incCounter(OHTTP_OPS, { route: 'token', result: 'denied' })
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const token = signOhttpToken({
    userId: req.user.id,
    deviceId: req.deviceId,
    jti: newJti()
  })
  incCounter(OHTTP_OPS, { route: 'token', result: 'ok' })
  res.json({ token, expiresInSeconds: OHTTP_TOKEN_TTL_SEC })
})

router.post('/logout', async (req, res, next) => {
  const { endpoint } = req.body ?? {}
  if (endpoint) {
    try {
      await prisma.pushSubscription.deleteMany({
        where: { endpointSealed: await sealAtRest(endpoint) }
      })
    } catch (_e) {}
  }
  try {
    const refreshPayload = verifyTypedToken(String(req.cookies?.rt || ''), ['refresh'])
    const accessPayload = verifyTypedToken(String(req.cookies?.at || ''), ['access'])
    const payload =
      refreshPayload && typeof refreshPayload.sub === 'string' && refreshPayload.sub
        ? refreshPayload
        : null
    const accessUserId =
      typeof accessPayload?.id === 'string' && accessPayload.id ? accessPayload.id : null
    const userId =
      (payload && typeof payload.sub === 'string' && payload.sub) || accessUserId || null
    const loggedOutDeviceId = payload?.deviceId
      ? String(payload.deviceId)
      : accessPayload?.deviceId
        ? String(accessPayload.deviceId)
        : null

    if (payload && typeof payload.jti === 'string') {
      const stored = await prisma.refreshToken.findUnique({ where: { jti: payload.jti } })

      if (stored) {
        await revokeFamily(stored.familyId)
      } else {
        await prisma.refreshToken.updateMany({
          where: { jti: payload.jti },
          data: { revokedAt: new Date() }
        })
      }
    }

    if (userId) {
      await revokeUserTokens(redisClient, userId)

      try {
        await redisClient.del(identityKey('active_device', userId))
        await invalidateActiveDeviceCache(userId, redisClient)
      } catch (_re) {}

      await revokeConversationTokens(prisma, userId).catch((e: unknown) => {
        console.error('[logout] failed to bump conversation token epochs:', e)
        return 0
      })

      const kick = planDeviceLogoutKick({
        userId,
        deviceId: loggedOutDeviceId,
        reason: 'logout'
      })
      if (kick) {
        try {
          const { emitEventToUser, sendJsonToUser } = await import('../network/redisBridge.js')
          await emitEventToUser(
            kick.userId,
            'force_logout',
            { reason: kick.reason, deviceId: kick.deviceId },
            kick.deviceId
          )
          await sendJsonToUser(
            kick.userId,
            TransportOpCode.KICK,
            { reason: 'LOGOUT', deviceId: kick.deviceId },
            false,
            kick.deviceId
          )
        } catch (err) {
          console.error('[Auth] Failed to send KICK/force_logout for logout:', err)
        }
      }
    }
    clearAuthCookies(res)
    res.json({ ok: true })
  } catch (e) {
    next(e)
  }
})

router.get('/pow/challenge', requireAuth, async (req, res, next) => {
  try {
    const sodium = await getSodium()
    const salt = sodium.to_hex(sodium.randombytes_buf(16))
    const ip = cfAwareClientIp(req)
    const userId = req.user?.id
    const fingerprint = req.headers['x-nyx-fingerprint']
    const instId = req.headers['x-nyx-installation-id']

    const identity = resolvePowIdentity({ userId, instId, fingerprint, ip })
    if (!identity) {
      throw new ApiError(400, 'Cannot determine client identifier for PoW challenge.')
    }
    const rateKey = powRateKey(identity)

    let count = Number(
      await redisClient.eval(
        `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return current
`,
        { keys: [rateKey], arguments: ['86400'] }
      )
    )
    if (Number.isNaN(count) || count < 0) {
      count = 0
    }

    const difficulty = Math.min(4 + Math.floor(count / 1), 8)

    await redisClient.setEx(
      `pow:challenge:${req.user!.id}`,
      300,
      JSON.stringify({ salt, difficulty })
    )

    res.json({ salt, difficulty })
  } catch (e) {
    next(e)
  }
})

router.post(
  '/pow/verify',
  requireAuth,
  zodValidate({
    body: z.object({ nonce: z.number() })
  }),
  async (req, res, next) => {
    try {
      const { nonce } = req.body
      const userId = req.user!.id

      const vCount = Number(
        await redisClient.eval(
          `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return current
`,
          { keys: [`rl:powverify:${identityTag(userId)}`], arguments: ['3600'] }
        )
      )
      if (!Number.isNaN(vCount) && vCount > 30) {
        throw new ApiError(429, 'Too many verification attempts. Please try again later.')
      }

      const challengeData = await redisClient.get(`pow:challenge:${userId}`)
      if (!challengeData) {
        throw new ApiError(400, 'Challenge expired or invalid. Please request a new one.')
      }

      const { salt, difficulty } = JSON.parse(String(challengeData)) as {
        salt: string
        difficulty: number
      }

      const targetPrefix = '0'.repeat(Math.max(1, Math.floor(difficulty / 2)))

      const nonceStr = nonce.toString()
      const saltBytes = Buffer.from(salt)
      const nonceBytes = Buffer.from(nonceStr)

      const combinedSalt = Buffer.concat([saltBytes, nonceBytes])

      const hashBuffer = await argon2.hash('nyx_pow_sequence', {
        salt: combinedSalt,
        type: argon2.argon2id,
        memoryCost: 16384,
        timeCost: 1,
        parallelism: 1,
        hashLength: 32,
        raw: true
      })

      const hash = hashBuffer.toString('hex')

      if (hash.startsWith(targetPrefix)) {
        await redisClient.del(`pow:challenge:${userId}`)
        await prisma.user.update({
          where: { id: userId },
          data: { isVerified: true }
        })
        void markPirSnapshotDirty('verify-pow')
        res.json({ success: true, message: 'Account verified via Proof of Work' })
      } else {
        throw new ApiError(400, 'Invalid Proof of Work. Hash does not meet difficulty target.')
      }
    } catch (e) {
      next(e)
    }
  }
)

export default router
