// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { Router } from 'express'
import { prisma } from '../lib/prisma.js'
import { ApiError } from '../utils/errors.js'
import { env } from '../config.js'
import { requireAuth } from '../middleware/auth.js'
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse
} from '@simplewebauthn/server'
import { isoBase64URL } from '@simplewebauthn/server/helpers'
import { nanoid } from 'nanoid'
import { markPirSnapshotDirty } from '../pir/dirty.js'
import { parseCredentialTransports, toBase64UrlCredentialId } from '../utils/webauthnCredentials.js'
import { ensureUserShareId } from '../utils/userShareId.js'
import { deviceActivityBucket } from '../utils/temporalBucket.js'
import { deviceInstallationTag } from '../utils/atRestSecrets.js'
import { indexDeviceFingerprint, issueTokens, setAuthCookies } from './auth.js'

const router: Router = Router()

const rpID = env.webauthnRpID
const expectedOrigin = env.webauthnOrigins
const rpName = 'NYX'

router.get('/webauthn/register/options', requireAuth, async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Unauthorized')

    const userAuthenticators = await prisma.authenticator.findMany({
      where: { userId: req.user.id }
    })

    const user = await prisma.user.findUnique({ where: { id: req.user.id } })
    const forceNew = req.query.force === 'true'

    type GenOpts = Parameters<typeof generateRegistrationOptions>[0]
    type ExcludeCredential = NonNullable<GenOpts['excludeCredentials']>[number]

    const excludeCredentials = forceNew
      ? []
      : userAuthenticators.reduce((acc: ExcludeCredential[], auth) => {
          const id = toBase64UrlCredentialId(auth.credentialID)
          if (!id) {
            console.warn('Skipping invalid credential ID:', auth.credentialID)
            return acc
          }
          acc.push({
            id,
            transports: parseCredentialTransports(
              auth.transports
            ) as ExcludeCredential['transports']
          })
          return acc
        }, [])

    const options = await generateRegistrationOptions({
      rpName,
      rpID,
      userID: new Uint8Array(Buffer.from(req.user.id)),
      userName: user?.usernameHash || 'Anonymous User',
      attestationType: 'none',
      excludeCredentials,
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'required',
        authenticatorAttachment: 'platform'
      }
    })

    await prisma.user.update({
      where: { id: req.user.id },
      data: { currentChallenge: options.challenge }
    })

    res.json(options)
  } catch (e) {
    next(e)
  }
})

router.post('/webauthn/register/verify', requireAuth, async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Unauthorized')
    const { body } = req

    const user = await prisma.user.findUnique({ where: { id: req.user.id } })
    if (!user || !user.currentChallenge) throw new ApiError(400, 'No challenge found.')

    const verification = await verifyRegistrationResponse({
      response: body,
      expectedChallenge: user.currentChallenge,
      expectedOrigin,
      expectedRPID: rpID
    })

    if (verification.verified && verification.registrationInfo) {
      const { credential, credentialDeviceType, credentialBackedUp, userVerified } =
        verification.registrationInfo
      const { id: credentialID, publicKey: credentialPublicKey, counter } = credential

      await prisma.authenticator.create({
        data: {
          id: nanoid(),
          credentialID,
          userId: user.id,
          credentialPublicKey: isoBase64URL.fromBuffer(credentialPublicKey),
          counter: BigInt(counter),
          credentialDeviceType,
          credentialBackedUp,
          transports: body.response.transports ? body.response.transports.join(',') : null
        }
      })

      const deviceBound = credentialBackedUp === false && userVerified === true

      await prisma.user.update({
        where: { id: user.id },
        data: { currentChallenge: null, ...(deviceBound ? { isVerified: true } : {}) }
      })
      if (deviceBound) void markPirSnapshotDirty('verify-webauthn')
      res.json({ verified: true, isVerified: user.isVerified || deviceBound, deviceBound })
    } else {
      res.status(400).json({ verified: false, error: 'Verification failed' })
    }
  } catch (e) {
    next(e)
  }
})

router.get('/webauthn/credentials', requireAuth, async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Unauthorized')
    const rows = await prisma.authenticator.findMany({
      where: { userId: req.user.id },
      select: {
        credentialID: true,
        transports: true,
        credentialDeviceType: true,
        credentialBackedUp: true
      }
    })
    res.json({
      rpID,
      credentials: rows.map((row) => ({
        id: row.credentialID,
        transports: row.transports ? row.transports.split(',') : undefined,
        deviceType: row.credentialDeviceType,
        backedUp: row.credentialBackedUp
      }))
    })
  } catch (e) {
    next(e)
  }
})

router.get('/webauthn/login/options', async (req, res, next) => {
  try {
    const options = await generateAuthenticationOptions({
      rpID,
      userVerification: 'required'
    })
    res.cookie('webauthn_challenge', options.challenge, {
      httpOnly: true,
      maxAge: 60000,
      secure: env.nodeEnv === 'production'
    })
    res.json(options)
  } catch (e) {
    next(e)
  }
})

router.post('/webauthn/login/verify', async (req, res, next) => {
  try {
    const { body } = req
    const challenge = req.cookies.webauthn_challenge
    if (!challenge) throw new ApiError(400, 'Challenge expired or missing.')

    const credentialID = body.id
    const userAuthenticator = await prisma.authenticator.findUnique({
      where: { credentialID },
      include: { user: true }
    })

    if (!userAuthenticator) throw new ApiError(400, 'Unknown device.')

    type VerifyOpts = Parameters<typeof verifyAuthenticationResponse>[0]

    const verification = await verifyAuthenticationResponse({
      response: body,
      expectedChallenge: challenge,
      expectedOrigin,
      expectedRPID: rpID,
      credential: {
        id: userAuthenticator.credentialID,
        publicKey: isoBase64URL.toBuffer(userAuthenticator.credentialPublicKey),
        counter: Number(userAuthenticator.counter),
        transports: userAuthenticator.transports
          ? (userAuthenticator.transports.split(',') as NonNullable<
              VerifyOpts['credential']
            >['transports'])
          : undefined
      },
      requireUserVerification: true
    } as VerifyOpts)

    if (verification.verified) {
      res.clearCookie('webauthn_challenge')
      const { authenticationInfo } = verification

      await prisma.authenticator.update({
        where: { id: userAuthenticator.id },
        data: { counter: BigInt(authenticationInfo.newCounter) }
      })

      const safeUser = await prisma.user.findUnique({
        where: { id: userAuthenticator.user.id },
        select: {
          id: true,
          usernameHash: true,
          shareId: true,
          encryptedProfile: true,
          isVerified: true,
          role: true,
          bannedAt: true,
          banReason: true,
          devices: { orderBy: [{ lastActiveAt: 'desc' }, { createdAt: 'desc' }], take: 1 }
        }
      })

      if (!safeUser) throw new ApiError(404, 'User not found')
      if (safeUser.bannedAt)
        return res.status(403).json({
          error: 'ACCESS DENIED: Your account has been suspended.',
          reason: safeUser.banReason
        })

      const fingerprint = indexDeviceFingerprint(req.headers['x-nyx-fingerprint'])
      const _iid = req.headers['x-nyx-installation-id']
      const installationId = typeof _iid === 'string' ? _iid : undefined

      const latestDevice = safeUser.devices[0]
      let activeDeviceId = latestDevice?.id
      let encryptedPrivKeyStr = null

      if (latestDevice) {
        if (latestDevice.fingerprint && fingerprint && latestDevice.fingerprint !== fingerprint) {
          if (
            latestDevice.installationTag &&
            installationId &&
            latestDevice.installationTag === deviceInstallationTag(installationId)
          ) {
            await prisma.device.update({
              where: { id: latestDevice.id },
              data: { fingerprint, lastActiveAt: deviceActivityBucket() }
            })
          } else {
            console.warn(
              `[Security] Hardware/Anchor mismatch for device ${latestDevice.id} via WebAuthn. Forcing recovery flow.`
            )
            activeDeviceId = ''
          }
        } else {
          await prisma.device.update({
            where: { id: latestDevice.id },
            data: {
              lastActiveAt: deviceActivityBucket(),
              fingerprint: fingerprint || latestDevice.fingerprint,
              installationTag: installationId
                ? deviceInstallationTag(installationId)
                : latestDevice.installationTag
            }
          })
        }
      }

      // No active device (mismatch/unknown): withhold the key so the client
      // throws IDENTITY_RECOVERY_REQUIRED instead of silently staying bound.
      if (activeDeviceId) {
        encryptedPrivKeyStr = latestDevice?.encryptedPrivateKey
          ? Buffer.from(latestDevice.encryptedPrivateKey).toString('utf8')
          : null
      }

      let tokens: { access: string; refresh: string } | null = null
      if (activeDeviceId) {
        tokens = await issueTokens({ id: safeUser.id, role: safeUser.role }, activeDeviceId, req)
        setAuthCookies(res, tokens)
      }
      res.clearCookie('webauthn_challenge')

      res.json({
        verified: true,
        user: {
          id: safeUser.id,
          usernameHash: safeUser.usernameHash,
          shareId: await ensureUserShareId(safeUser),
          encryptedProfile: safeUser.encryptedProfile,
          isVerified: safeUser.isVerified,
          role: safeUser.role
        },
        accessToken: tokens?.access || undefined,
        encryptedPrivateKey: encryptedPrivKeyStr || undefined
      })
    } else {
      res.status(400).json({ verified: false })
    }
  } catch (e) {
    next(e)
  }
})

export default router
