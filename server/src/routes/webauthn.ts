// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
//
// WebAuthn (passkey) routes, split out of `routes/auth.ts`: register, list,
// and login. Login issues the same session cookies as the password flow, so the
// shared helpers are imported from `auth.ts` instead of copied.

import { Router } from 'express'
import { prisma } from '../lib/prisma.js'
import { ApiError } from '../utils/errors.js'
import { env } from '../config.js'
import { requireAuth } from '../middleware/auth.js'
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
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

    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    const forceNew = req.query.force === 'true';
    
    type GenOpts = Parameters<typeof generateRegistrationOptions>[0];
    type ExcludeCredential = NonNullable<GenOpts['excludeCredentials']>[number];

    // [2026-10-18] `id` MUST be a `Base64URLString`, not a Buffer. `simplewebauthn`
    // v13 validates each id via `input.replace(...)`; a Buffer has no `.replace`,
    // so a Buffer here throws TypeError → 500 on every account that already has
    // an authenticator (e.g. the attestation credential from registration). That
    // was the "internal server error" when the user pressed verify/biometric.
    const excludeCredentials = forceNew ? [] : userAuthenticators.reduce((acc: ExcludeCredential[], auth) => {
        const id = toBase64UrlCredentialId(auth.credentialID);
        if (!id) {
          console.warn('Skipping invalid credential ID:', auth.credentialID);
          return acc;
        }
        acc.push({ id, transports: parseCredentialTransports(auth.transports) as ExcludeCredential['transports'] });
        return acc;
      }, []);

    const options = await generateRegistrationOptions({
      rpName,
      rpID,
      userID: new Uint8Array(Buffer.from(req.user.id)),
      userName: user?.usernameHash || "Anonymous User", 
      attestationType: 'none',
      excludeCredentials,
      authenticatorSelection: {
        residentKey: 'preferred',
        // `required` here too: a created credential must be able to satisfy UV,
        // because `/webauthn/login/options` now demands `required`. If create()
        // allowed `preferred`, it would mint credentials that can be created but
        // not used to log in.
        userVerification: 'required',
        authenticatorAttachment: 'platform'
      }
    })

    await prisma.user.update({
      where: { id: req.user.id },
      data: { currentChallenge: options.challenge }
    })

    res.json(options)
  } catch (e) { next(e) }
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
      const { credential, credentialDeviceType, credentialBackedUp, userVerified } = verification.registrationInfo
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

      // [2026-10-18] `isVerified` means "there is device proof", not "has an
      // authenticator". A synced passkey (`credentialBackedUp=true`) can be used
      // on another device and carries no device proof — as on the attestation
      // path, the account must not be upgraded because of it.
      // Device-bound + user verification (Windows Hello/TPM, security key,
      // kredensial "this device only") tetap memenuhi kriteria.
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
  } catch (e) { next(e) }
})

/**
 * [2026-10-18] List the credentials of the currently signed-in user.
 *
 * Used to **enroll PRF unlock on an existing credential** (e.g. the attestation
 * credential from registration) instead of creating a second passkey in
 * Google/Apple Password Manager. Without this endpoint the only option was
 * `register/options`, which always creates a new credential.
 *
 * Only public metadata is returned: credential ID, transports, device type, and
 * backup status — no public/private keys.
 */
router.get('/webauthn/credentials', requireAuth, async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Unauthorized')
    const rows = await prisma.authenticator.findMany({
      where: { userId: req.user.id },
      select: { credentialID: true, transports: true, credentialDeviceType: true, credentialBackedUp: true }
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
  } catch (e) { next(e) }
})

router.get('/webauthn/login/options', async (req, res, next) => {
  try {
    // [2026-10-18] `required`: this assertion mints a session. With `preferred`,
    // an authenticator that only sends user presence (a touch) could log in, so
    // the "log in with biometrics" claim would only be enforced by PRF decryption
    // on the client — not by the server. The client does need UV for PRF, but a
    // session must not depend on a local step that can be skipped.
    const options = await generateAuthenticationOptions({
      rpID,
      userVerification: 'required'
    })
    res.cookie('webauthn_challenge', options.challenge, { httpOnly: true, maxAge: 60000, secure: env.nodeEnv === 'production' })
    res.json(options)
  } catch (e) { next(e) }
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

    type VerifyOpts = Parameters<typeof verifyAuthenticationResponse>[0];

    const verification = await verifyAuthenticationResponse({
      response: body,
      expectedChallenge: challenge,
      expectedOrigin,
      expectedRPID: rpID,
      credential: {
        id: userAuthenticator.credentialID,
        publicKey: isoBase64URL.toBuffer(userAuthenticator.credentialPublicKey),
        counter: Number(userAuthenticator.counter),
        transports: userAuthenticator.transports ? (userAuthenticator.transports.split(',') as NonNullable<VerifyOpts['credential']>['transports']) : undefined
      },
      // [2026-10-18] UV required: a session must not be born from a presence-only
      // assertion (see the comment in /webauthn/login/options).
      requireUserVerification: true
    } as VerifyOpts)

    if (verification.verified) {
      // Challenge sekali pakai: cookie dibersihkan setelah verifikasi sukses
      // so the next assertion cannot reuse the same challenge.
      res.clearCookie('webauthn_challenge');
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
          subscriptionTier: true,
          bannedAt: true,
          banReason: true,
          devices: { orderBy: [{ lastActiveAt: 'desc' }, { createdAt: 'desc' }], take: 1 }
        }
      })

      if (!safeUser) throw new ApiError(404, 'User not found')
      if (safeUser.bannedAt) return res.status(403).json({ error: 'ACCESS DENIED: Your account has been suspended.', reason: safeUser.banReason })

      const fingerprint = indexDeviceFingerprint(req.headers['x-nyx-fingerprint']);
      const _iid = req.headers['x-nyx-installation-id'];
      const installationId = typeof _iid === 'string' ? _iid : undefined;

      const latestDevice = safeUser.devices[0];
      let activeDeviceId = latestDevice?.id;
      let encryptedPrivKeyStr = null;

      if (latestDevice) {
         if (latestDevice.fingerprint && fingerprint && latestDevice.fingerprint !== fingerprint) {
             // [docs/28 Tier 1.5] the column stores a TAG → compare the tagged value.
             if (latestDevice.installationTag && installationId && latestDevice.installationTag === deviceInstallationTag(installationId)) {
                 await prisma.device.update({
                     where: { id: latestDevice.id },
                     data: { fingerprint, lastActiveAt: deviceActivityBucket() }
                 });
             } else {
                 console.warn(`[Security] Hardware/Anchor mismatch for device ${latestDevice.id} via WebAuthn. Forcing recovery flow.`);
                 activeDeviceId = '';
             }
         } else {
             await prisma.device.update({
                 where: { id: latestDevice.id },
                 data: { 
                     lastActiveAt: deviceActivityBucket(), 
                     fingerprint: fingerprint || latestDevice.fingerprint, 
                     installationTag: installationId ? deviceInstallationTag(installationId) : latestDevice.installationTag 
                 }
             });
         }
      }

      if (!activeDeviceId) {
          // Force recovery flow by not sending tokens or keys.
          // The client will see a 200 OK without keys and throw IDENTITY_RECOVERY_REQUIRED.
      } else {
          encryptedPrivKeyStr = latestDevice?.encryptedPrivateKey
            ? Buffer.from(latestDevice.encryptedPrivateKey).toString('utf8')
            : null;
      }

      let tokens: { access: string; refresh: string } | null = null;
      if (activeDeviceId) {
          tokens = await issueTokens({ id: safeUser.id, role: safeUser.role }, activeDeviceId, req);
          setAuthCookies(res, tokens);
      }
      res.clearCookie('webauthn_challenge')

      res.json({
        verified: true,
        user: { id: safeUser.id, usernameHash: safeUser.usernameHash, shareId: await ensureUserShareId(safeUser), encryptedProfile: safeUser.encryptedProfile, isVerified: safeUser.isVerified, role: safeUser.role, subscriptionTier: safeUser.subscriptionTier },
        accessToken: tokens?.access || undefined,
        encryptedPrivateKey: encryptedPrivKeyStr || undefined
      })    } else {
      res.status(400).json({ verified: false })
    }
  } catch (e) { next(e) }
})

export default router
