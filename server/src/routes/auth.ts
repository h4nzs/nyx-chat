// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
import { Router, Response, CookieOptions, Request } from 'express'
import { prisma } from '../lib/prisma.js'
import { hashPassword, verifyPassword } from '../utils/password.js'
import { ApiError } from '../utils/errors.js'
import { newJti, refreshExpiryDate, signAccessToken, signRefreshToken, verifyTypedToken, signTransportTicket } from '../utils/jwt.js'
import { z } from 'zod'
import { zodValidate } from '../utils/validate.js'
import { authCookieOptions, clearAuthCookies, isEphemeralGuestSubject, revokeFamily } from '../utils/sessionUtils.js'
// [BUGFIX 2026-10-18] Refresh-token rotation replay classification (see the util).
import {
  classifyRefreshReplay,
  loadLiveRefreshTip,
  refreshReplayGraceMs,
  sessionEndedError,
  type RefreshReplayDb,
} from '../utils/refreshReplay.js'
import { powRateKey, resolvePowIdentity } from '../utils/powIdentity.js'
import { cfAwareClientIp } from '../utils/clientIp.js'
import { env } from '../config.js'
import { requireAuth } from '../middleware/auth.js'
import { authLimiter, burnerLimiter } from '../middleware/rateLimiter.js'
// [docs/35 Phase 4d] A changed user/device row makes the PIR snapshot stale;
// mark its generation so the interval job (3 minutes) rebuilds it instead of
// waiting for the daily 04:15 cron.
import { markPirSnapshotDirty } from '../pir/dirty.js'
import { getSodium } from '../lib/sodium.js'
import { invalidateActiveDeviceCache } from '../utils/redisResilience.js'
import {
  deviceInstallationTag,
  generateShareId,
  identifierLookupCandidates,
  openAtRest,
  pepperedIdentifier,
  sealAtRest,
} from '../utils/atRestSecrets.js'
import { consumeRecoveryNonce } from '../utils/recoveryNonce.js'
import { ensureUserShareId } from '../utils/userShareId.js'
// [LINK 2026-10-18] Device pairing state machine over QR (token → pending →
// approved → complete). The logic is pure and testable without Prisma/Redis.
import {
  LINK_TOKEN_PATTERN,
  approvePendingLink,
  consumeLinkToken,
  createPendingLink,
  denyPendingLink,
  getApprovedDeviceId,
  getLinkState,
  readPendingLink,
  takeApprovedLink,
  type LinkingSealer,
  type LinkingStore,
} from '../utils/deviceLinking.js'
// [docs/40] History archive: intent → preparing → ready (state sealed in Redis).
import { hasHistoryIntent, markHistoryIntent, readHistoryState } from '../utils/linkHistory.js'
// [docs/28 Tier 1.5 / D14] Redis keys use a tag, not the raw userId (Redis = an artifact equivalent to a dump).
// [docs/28 Tier 4] at-rest identity: Redis keys do not embed the raw userId.
import { identityKey, identityTag } from '../utils/redisIdentity.js'
// [docs/30 §30.12 WS-H] Registration burst guard (per IP-hash source & installation).
import { enforceRegistrationBurst, mayWaiveAttestation } from '../utils/registrationGuard.js'
import { isUsernameTombstoned, lockUsername } from '../utils/deletedAccount.js'
// [AUDIT PASS 6 — N6-01] Device-scoped KICK plan for `/logout`.
import { planDeviceLogoutKick } from '../utils/logoutKick.js'
import { revokeConversationTokens } from '../utils/routingIdentity.js'
// [docs/30 §30.12 WS-H] A REJECTED attestation must be visible without reading
// logs: `root_not_trusted` = the operator root bundle is behind,
// `rejected`/`accepted` = the rejection rate (ops/prometheus/alerts.yml,
// `nyx-attestation` group).
import { ATTESTATION_REGISTRATION, OHTTP_OPS, incCounter } from '../utils/metrics.js'
// [docs/35 Phase 3] OHTTP token carriage (120-second lifetime, allowlist scope).
import { OHTTP_TOKEN_TTL_SEC, signOhttpToken } from '../utils/ohttpToken.js'
import { isOhttpEnabled } from '../ohttp/config.js'
// [docs/28 Tier 2 — B4] temporal metadata buckets (day/15 minutes).
import { dayBucket, deviceActivityBucket } from '../utils/temporalBucket.js'
import { nanoid } from 'nanoid'
import argon2 from 'argon2'
import crypto from 'crypto'
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse
} from '@simplewebauthn/server'
import { isoBase64URL } from '@simplewebauthn/server/helpers'
// [docs/30 §30.5 WS-A] Identity key trail in the Key Transparency log.
import {
  KT_KEY_VERSION_RECOVERY,
  KT_KEY_VERSION_REGISTRATION,
  publishKeyTransparencyEntry
} from '../utils/keyTransparency.js'
// [docs/30 §30.5 WS-A] Identity key rotation on the login path → KT log entries.
import {
  identityKeysChanged,
  publishIdentityKeyChange
} from '../utils/ktIdentityLog.js'
import { searchOprfIndexForIdentifier } from '../utils/searchOprf.js'
// [docs/30 §30.12 WS-H] Device attestation for new accounts (sybil gate).
import {
  attestationPolicyFromEnv,
  attestationReasonCode,
  consumeAttestationChallenge,
  storeAttestationChallenge,
  verifyNewAccountAttestation
} from '../utils/webauthnAttestation.js'
// [2026-10-18] Normalize WebAuthn credential IDs (Buffer → Base64URLString).
import { parseCredentialTransports, toBase64UrlCredentialId } from '../utils/webauthnCredentials.js'
import { Buffer } from 'buffer'
import { redisClient } from '../lib/redis.js'
// ✅ FIX: import the JWT Payload type from shared
import { TransportOpCode, ML_DSA_65_PUBLIC_KEY_BYTES, PQ_V2_DOMAINS } from '@nyx/shared'
import { verifyMlDsaSignature } from '../utils/mlDsa.js'
// [LINK] Link-request notification to the old device (the same relay as every
// other KEY_SYNC event — WSS and WebTransport alike).
import { sendJsonToUser } from '../network/redisBridge.js'

/**
 * [docs/28 Tier 0 — D7] A device fingerprint is a low-entropy identifier
 * (UA + language + timezone + screen + hardware), so its raw hash can be
 * enumerated from a dump. Index it with HMAC(pepper): the value stays
 * deterministic for binding login attempts, but the DB dump does not carry the
 * raw fingerprint. Note: old (raw) rows will not match once — a user just has
 * to log in once to rebind the indexed value.
 */
function indexDeviceFingerprint(raw?: string | string[]): string | undefined {
  const value = typeof raw === 'string' ? raw.trim() : '';
  return value ? pepperedIdentifier(value) : undefined;
}

function getGenericDeviceName(userAgent?: string | string[]): string {
  if (!userAgent) return 'Unknown Device';
  const ua = String(userAgent);
  if (ua.includes('Windows')) return 'Windows Device';
  if (ua.includes('Android')) return 'Android Device';
  if (ua.includes('iPhone') || ua.includes('iPad')) return 'iOS Device';
  if (ua.includes('Mac OS')) return 'Mac Device';
  if (ua.includes('Linux')) return 'Linux Device';
  return 'Web Browser Session';
}

const router: Router = Router()

router.get('/transport-ticket', requireAuth, (req, res) => {
  if (!req.user || !req.deviceId) {
    throw new ApiError(401, 'Session incomplete for ticket issuance');
  }
  
  const ticket = signTransportTicket({ 
    id: req.user.id, 
    deviceId: req.deviceId 
  });
  
  res.json({ ticket });
});

const rpName = 'NYX'
// [AUDIT self-host passkeys] RP ID/origin come from deployment configuration,
// not a hardcoded official domain. A self-host on another domain can still use
// passkeys; boot validation lives in `utils/webauthnConfig.ts`.
const rpID = env.webauthnRpID
const expectedOrigin = env.webauthnOrigins

function setAuthCookies (res: Response, { access, refresh }: { access: string; refresh: string }) {
  // [OPS 2026-10-25] Options (including `domain` from COOKIE_DOMAIN) are shared
  // with `clearAuthCookies` so a cookie is not “set on one domain, cleared on
  // another”. See utils/sessionUtils.ts.
  const cookieOptions: CookieOptions = authCookieOptions()
  res.cookie('at', access, { ...cookieOptions, maxAge: 1000 * 60 * 15 })
  res.cookie('rt', refresh, { ...cookieOptions, maxAge: 1000 * 60 * 60 * 24 * 30 })
}

async function issueTokens (user: { id: string, role?: string }, deviceId: string, req: Request, familyId?: string) {
  const accessJti = newJti()
  const access = signAccessToken({ id: user.id, role: user.role, deviceId, jti: accessJti })
  const refreshJti = newJti()
  const refresh = signRefreshToken({ sub: user.id, jti: refreshJti, deviceId })

  // [docs/28 Tier 0 — D5] ipAddress & userAgent are NO LONGER persisted: an
  // unkeyed IP hash (8 bytes) is enumerable (IPv4 2^32) and a plaintext
  // userAgent is a device/browser fingerprint. The session list uses
  // Device.name + the isCurrent flag.

  // GUEST users (Burner Chat) are ephemeral and don't exist in the User/Device tables.
  // We skip DB persistence for their refresh tokens to avoid FK constraint violations.
  // Same for an empty deviceId (recovery flow: login without local keys) —
  // the refresh token is not persisted because there is no valid device
  // (FK RefreshToken_deviceId_fkey).
  if (user.role !== 'GUEST' && deviceId) {
    // Enforce "One User, One Active Device": Revoke all existing sessions for this user.
    // [2026-10-29] There used to be a 15-minute bypass (`is_migrating`) for
    // transferring a vault over QR; that flow is deleted, so no path may create
    // two legitimate devices at once anymore.
    await prisma.refreshToken.deleteMany({
        where: {
            device: { userId: user.id }
        }
    });

    // Generate familyId for token rotation tracking (reuse detection)
    const tokenFamilyId = familyId || crypto.randomUUID();

    await prisma.refreshToken.create({
      data: { jti: refreshJti, deviceId, familyId: tokenFamilyId, expiresAt: refreshExpiryDate() }
    })

    // Store active device in Redis for instant WebTransport validation (Lapis 1 Security)
    // [ROBUSTNESS] When deviceId CHANGES (login on a new device / after
    // logout), send an invalidation signal so the 60s local cache on EVERY
    // instance is dropped — without it a legitimate new device is blocked for
    // up to 60s by a cache that still holds the old deviceId. The same device
    // (refresh) needs no signal.
    let deviceChanged = true;
    try {
      const activeDeviceKey = identityKey('active_device', user.id);
      const prevDevice = await redisClient.get(activeDeviceKey);
      deviceChanged = prevDevice !== deviceId;
      if (prevDevice !== deviceId) {
        await redisClient.setEx(activeDeviceKey, 86400 * 30, deviceId); // 30 days
        await invalidateActiveDeviceCache(user.id, redisClient);
      } else {
        await redisClient.setEx(activeDeviceKey, 86400 * 30, deviceId); // 30 days
      }
    } catch (redisErr) {
      console.error('[Redis] Failed to set active device cache:', redisErr);
    }

    // [audit] A new device REPLACES the old one. Deleting the old refresh tokens
    // is not enough: message routes authorize with per-conversation tokens that
    // carry no JWT, so the replaced device would keep reading and sending. Bump
    // the epochs here too (`DELETE /api/sessions/:jti` does the same); the new
    // device re-syncs its own tokens after login.
    if (deviceChanged) {
      await revokeConversationTokens(prisma, user.id).catch((e: unknown) => {
        console.error('[Auth] failed to bump conversation token epochs on new device:', e);
        return 0;
      });
    }

    // [docs/28 Tier 2 — B4] User activity is truncated to a DAY; write only when
    // the day changes (updateMany = no-op if it is already today) so there is no
    // write on every refresh. `lastActiveDay` replaces the precision of
    // `lastActiveAt`.
    try {
      await prisma.user.updateMany({
        where: { id: user.id, lastActiveDay: { lt: dayBucket() } },
        data: { lastActiveDay: dayBucket() },
      });
    } catch (activeErr) {
      console.warn('[Auth] Failed to update lastActiveDay:', activeErr);
    }
  }
  
  return { access, refresh, familyId: familyId || crypto.randomUUID() }
}

async function verifyTurnstileToken (token: string): Promise<boolean> {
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
      const outcome = await result.json() as { success: boolean }
      return outcome.success
    } catch {
      return false
    }
  }

  // 1. Try with configured secret
  const ok = await verify(process.env.TURNSTILE_SECRET_KEY || '')
  if (ok) return true

  // 2. If dev, try with dummy secret (for localhost sitekey: 1x00000000000000000000AA)
  if (env.nodeEnv !== 'production') {
    return await verify('1x0000000000000000000000000000000AA')
  }

  return false
}

const isValidBase64Url = (str: string, expectedBytes?: number) => {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(str)) return false;
  if (expectedBytes) {
    try {
      const buf = Buffer.from(str, 'base64url');
      if (buf.byteLength !== expectedBytes) return false;
    } catch {
      return false;
    }
  }
  return true;
};

const validateKey = (expectedBytes?: number) => z.string().refine(val => isValidBase64Url(val, expectedBytes), { message: `Invalid key format or length (expected ${expectedBytes || 'valid base64url'})` });

/**
 * [audit F-05] Fixed Argon2 hash for the "no such account" path.
 *
 * Without it `/login` answers before hashing when the username is unknown, so
 * response time separates "no such account" from "wrong password" and confirms
 * a guessed identifier. The dummy is generated once per process with the same
 * parameters as a real hash.
 */
let dummyPasswordHash: Promise<string> | null = null;
function getDummyPasswordHash (): Promise<string> {
  dummyPasswordHash ??= hashPassword(crypto.randomBytes(32).toString('hex'));
  return dummyPasswordHash;
}

/**
 * [docs/30 §30.12 WS-H] Attestation options for new-account registration.
 *
 * Public (no account yet) and bounded by `authLimiter`. Attestation is requested
 * as `direct` so the attestation statement is actually sent, and the challenge
 * is stored one-time in Redis (`attestation:chal:*`, 10-minute TTL) — the proof
 * cannot be replayed to create a second account.
 */
router.post('/register/attestation-options', authLimiter, async (_req, res, next) => {
  try {
    const options = await generateRegistrationOptions({
      rpName,
      rpID,
      // No account yet: a random user id (not linked to any usernameHash).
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
  } catch (e) { next(e) }
})

router.post('/register', authLimiter, zodValidate({
  body: z.object({
    usernameHash: z.string().min(10),
    password: z.string().min(8).max(128),
    encryptedProfile: z.string().optional(),
    pqPublicKey: validateKey(1216),
    signingKeyV2: validateKey(ML_DSA_65_PUBLIC_KEY_BYTES),
    encryptedPrivateKeys: z.string().optional(),
    deviceName: z.string().optional(),
    turnstileToken: z.string().optional(),
    // [docs/30 §30.12 WS-H] Attestation proof (requested only when the gate is on).
    attestation: z.object({
      challenge: z.string().min(1).max(256),
      response: z.unknown()
    }).optional(),
    // A device with no authenticator at all (Linux desktop without a security
    // key) cannot *prove* that absence; the client only declares it, and the
    // server accepts it ONLY when the operator enables
    // ABUSE_ATTESTATION_ALLOW_UNATTESTED. Accounts born this way are
    // isVerified=false.
    attestationUnavailable: z.boolean().optional()
  })
}),
async (req, res, next) => {
  try {
    const { usernameHash, password, encryptedProfile, pqPublicKey, signingKeyV2, encryptedPrivateKeys, deviceName, turnstileToken } = req.body

    const isHuman = await verifyTurnstileToken(turnstileToken || '')
    if (!isHuman) throw new ApiError(400, 'Bot detected. Please try again or reload page.')

    // [docs/28 Tier 0 — D6] The blind index is stored PEPPERED (HMAC of the
    // client's Argon2id value): its parameters are public and the salt is static,
    // so the raw hash can be attacked with a global rainbow table. In a dump,
    // without the pepper nothing can be reversed. The second candidate (the
    // submitted value as-is) serves echo: the client can send back the peppered
    // `usernameHash` the server returned (profile share link) — see
    // identifierLookupCandidates().
    const existingUser = await prisma.user.findFirst({
      where: { usernameHash: { in: identifierLookupCandidates(usernameHash) } },
      select: { id: true }
    })
    if (existingUser) throw new ApiError(409, 'Username already taken (Hash Collision).')

    // [docs/44 E] A recently deleted username is still reserved. Only the
    // peppered blind index is stored; the response does not say who the previous
    // owner was.
    if (await isUsernameTombstoned(prisma, pepperedIdentifier(usernameHash))) {
      throw new ApiError(409, 'USERNAME_RECENTLY_DELETED')
    }

    const passwordHash = await hashPassword(password)
    
    const fingerprint = indexDeviceFingerprint(req.headers['x-nyx-fingerprint']);
    const _iid = req.headers['x-nyx-installation-id'];
    const installationId = typeof _iid === 'string' ? _iid : undefined;

    // [docs/30 §30.12 WS-H] Cap bulk registration per source (HMAC'd IP, not a
    // raw IP), per installation, and per network (ASN from the local table).
    // No-op unless ABUSE_REGISTRATION_GUARD=on, so the escape hatch/rollback
    // needs no new logic deploy.
    const burst = await enforceRegistrationBurst({ ip: cfAwareClientIp(req), installationId });

    // [docs/30 §30.12 WS-H step 2] Device attestation gate: required by env (all
    // new accounts) OR by the per-ASN sybil burst heuristic. Verified BEFORE the
    // account is created — a failure leaves no User row.
    const attestationRequired = process.env.ABUSE_REQUIRE_ATTESTATION === 'on' || burst.requireAttestation;
    const attestationWaivable = mayWaiveAttestation(process.env, {
      requestedByBurst: burst.requireAttestation
    });
    let attestedCredential: {
      credentialId: string;
      publicKey: Uint8Array<ArrayBuffer>;
      counter: number;
      deviceType: string;
      backedUp: boolean;
      tier: string;
    } | null = null;

    if (attestationRequired) {
      const proof = req.body.attestation as { challenge: string; response: unknown } | undefined;
      if (!proof) {
        if (attestationWaivable && req.body.attestationUnavailable === true) {
          // A device with no authenticator at all (Linux desktop without a
          // platform authenticator or security key). There is no proof to send —
          // the client declares it, and the server accepts it ONLY because the
          // operator enabled ABUSE_ATTESTATION_ALLOW_UNATTESTED. The account is
          // born with isVerified=false, so the sandbox (upload, broad search)
          // stays closed; metrics make this population visible.
          incCounter(ATTESTATION_REGISTRATION, { result: 'unattested', reason: 'no_authenticator' });
          console.warn(
            '[WS-H] New account created WITHOUT attestation: device has no authenticator (ABUSE_ATTESTATION_ALLOW_UNATTESTED=on). isVerified=false.'
          );
        } else {
          // Not a security failure: the device/client has not run the WebAuthn
          // ceremony yet (e.g. no platform authenticator). Still counted — a
          // spike here means the policy is unmet on the client side.
          incCounter(ATTESTATION_REGISTRATION, { result: 'missing', reason: 'none' });
          throw new ApiError(428, 'ATTESTATION_REQUIRED');
        }
      } else {
        const challengeAlive = await consumeAttestationChallenge(redisClient, proof.challenge);
        if (!challengeAlive) {
          incCounter(ATTESTATION_REGISTRATION, { result: 'challenge_invalid', reason: 'none' });
          throw new ApiError(403, 'ATTESTATION_CHALLENGE_INVALID');
        }

        let verification;
        try {
          verification = await verifyNewAccountAttestation({
            response: proof.response,
            expectedChallenge: proof.challenge,
            expectedOrigin,
            expectedRPID: rpID,
            policy: attestationPolicyFromEnv()
          });
        } catch (verifyErr) {
          // Response invalid per the library (structure/signature) → reject, do not 500.
          console.warn('[WS-H] New-account attestation is invalid:', verifyErr);
          incCounter(ATTESTATION_REGISTRATION, { result: 'malformed', reason: 'none' });
          throw new ApiError(403, 'ATTESTATION_INVALID');
        }

        if (!verification.verified || !verification.credentialId || !verification.credentialPublicKey) {
          // POLICY rejection: cryptography is valid, but the proof does not meet
          // the device criteria. The reason is mapped to a short code
          // (`root_not_trusted`, …) so both attestation alert rules can tell them
          // apart.
          //
          // This metadata is recorded because `NOT_HARDWARE_ATTESTATION` has two
          // causes that need DIFFERENT action: a browser that does not forward
          // attestation at all (Firefox Android) vs a synced passkey owned by
          // Google/Apple Password Manager, which carries no device proof and is
          // marked `multiDevice`. Without the AAGUID + credential type the
          // operator only sees "device cannot" without knowing whether to change
          // the browser or whether the policy does not fit.
          console.warn('[WS-H] New-account attestation rejected:', {
            reason: verification.reason ?? 'UNKNOWN',
            tier: verification.tier,
            aaguid: verification.aaguid ?? 'none',
            deviceType: verification.credentialDeviceType ?? 'unknown',
            backedUp: verification.credentialBackedUp
          });
          incCounter(ATTESTATION_REGISTRATION, {
            result: 'rejected',
            reason: attestationReasonCode(verification.reason)
          });
          throw new ApiError(403, `ATTESTATION_REJECTED: ${verification.reason ?? 'UNKNOWN'}`);
        }

        incCounter(ATTESTATION_REGISTRATION, { result: 'accepted', reason: 'none' });

        attestedCredential = {
          credentialId: verification.credentialId,
          publicKey: verification.credentialPublicKey,
          counter: verification.counter,
          deviceType: verification.credentialDeviceType ?? 'singleDevice',
          backedUp: verification.credentialBackedUp,
          tier: verification.tier
        };
      }
    }

    // [docs/44 §44.20.1] Registration takes the same advisory lock as account
    // deletion and re-checks the tombstone under it: a delete that commits
    // between the check above and this insert can no longer be bypassed.
    const user = await prisma.$transaction(async (tx) => {
      await lockUsername(tx, pepperedIdentifier(usernameHash))
      if (await isUsernameTombstoned(tx, pepperedIdentifier(usernameHash))) {
        throw new ApiError(409, 'USERNAME_RECENTLY_DELETED')
      }
      return tx.user.create({
        data: {
          usernameHash: pepperedIdentifier(usernameHash),
          // [docs/35 Phase 4a] OPRF index for search; NULL when the gate is off.
          oprfIndex: searchOprfIndexForIdentifier(usernameHash),
          // [docs/28 §R5] Public ID separate from the blind index.
          shareId: generateShareId(),
          passwordHash,
          // [docs/28 Tier 2 — B4] registration day (daily bucket), not a second.
          lastActiveDay: dayBucket(),
          encryptedProfile,
          // [WS-H] Only `hardware`-tier attestation marks the account verified.
          // When the operator enables `ABUSE_ATTESTATION_ALLOW_NONE` (a synced
          // Google/Apple passkey — `fmt: none`, `multiDevice`) the account is
          // still created, but `isVerified` stays false: no device proof can be
          // claimed, and uploads/actions that need verification must not open
          // just because the WebAuthn ceremony completed.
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
              encryptedPrivateKey: encryptedPrivateKeys ? Buffer.from(encryptedPrivateKeys, 'utf8') : null,
              // [docs/28 Tier 1.5] device label & anchor are never plaintext.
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

    // A new user must be searchable after the next snapshot (≤ 3 minutes).
    void markPirSnapshotDirty('register')

    // [docs/30 §30.5 WS-A] Record the public keys in the KT log (no-op without
    // KT_V2_SERVER_URL). Fire-and-forget: registration latency does not depend on
    // the log; a failure shows as the `nyx_kt_writes_total{result="error"}` metric
    // + log (hashed search key, no identity).
    void publishKeyTransparencyEntry({
      usernameHash,
      pqIdentityKey: Buffer.from(pqPublicKey, 'base64url'),
      signingKeyV2: Buffer.from(signingKeyV2, 'base64url'),
      keyVersion: KT_KEY_VERSION_REGISTRATION,
      updatedAtDay: Math.floor(dayBucket().getTime() / 86_400_000),
    });
    const tokens = await issueTokens(user, deviceId, req)
    setAuthCookies(res, tokens)

    res.status(201).json({
      message: 'Registration successful.',
      user: { id: user.id, usernameHash: user.usernameHash, shareId: user.shareId, encryptedProfile: user.encryptedProfile, isVerified: user.isVerified, subscriptionTier: user.subscriptionTier },
      accessToken: tokens.access,
      deviceId,
      needVerification: false,
      // The accepted attestation tier (`hardware`/`self`), null when the gate is off.
      attestationTier: attestedCredential?.tier ?? null
    })
  } catch (e: unknown) {
    if (typeof e === 'object' && e !== null && 'code' in e && (e as Record<string, unknown>).code === 'P2002') {
      return next(new ApiError(409, 'Username already taken.'))
    }
    next(e)
  }
})

router.post('/login', authLimiter, zodValidate({
  body: z.object({
    usernameHash: z.string().min(10),
    password: z.string().min(8),
    pqPublicKey: validateKey(1216).optional(),
    signingKeyV2: validateKey(ML_DSA_65_PUBLIC_KEY_BYTES).optional(),
    encryptedPrivateKey: z.string().optional(),
    deviceName: z.string().optional(),
    deviceId: z.string().optional()
  })
}),async (req, res, next) => {
  try {
    const { usernameHash, password, pqPublicKey, signingKeyV2, encryptedPrivateKey, deviceName } = req.body
    const explicitDeviceId = req.body.deviceId;
    const fingerprint = indexDeviceFingerprint(req.headers['x-nyx-fingerprint']);
    const _iid = req.headers['x-nyx-installation-id'];
    const installationId = typeof _iid === 'string' ? _iid : undefined;

    const user = await prisma.user.findFirst({
      where: { usernameHash: { in: identifierLookupCandidates(usernameHash) } },
      include: {
        devices: { orderBy: [{ lastActiveAt: 'desc' }, { createdAt: 'desc' }] }
      }
    })

    if (!user) {
      // Spend the same Argon2 work as a real verification before answering.
      await verifyPassword(password, await getDummyPasswordHash()).catch(() => false);
      throw new ApiError(401, 'Invalid credentials')
    }
    if (user.bannedAt) return res.status(403).json({ error: 'ACCESS DENIED: Your account has been suspended.', reason: user.banReason })

    const ok = await verifyPassword(password, user.passwordHash)
    if (!ok) throw new ApiError(401, 'Invalid credentials')

    // [docs/35 Phase 4a] Refresh the OPRF index on login. Login is the only
    // place the server receives the raw Argon2 hash, so if the OPRF seed/pepper
    // changed, this is the chance to repair old rows (not just NULL). A failure
    // must not fail the login.
    const oprfIndex = searchOprfIndexForIdentifier(usernameHash);
    if (oprfIndex && oprfIndex !== user.oprfIndex) {
      try {
        await prisma.user.update({ where: { id: user.id }, data: { oprfIndex } });
        console.info('[OPRF] oprfIndex refreshed on login');
        // The index changed = old PIR records no longer match the client query.
        void markPirSnapshotDirty('login-oprf-index')
      } catch (error) {
        console.warn('[OPRF] failed to refresh oprfIndex on login:', error);
      }
    }

    let activeDeviceId = '';
    let activeEncryptedPrivateKey = '';
    let identityChanged = false;

    if (pqPublicKey && signingKeyV2 && encryptedPrivateKey) {
      let device = null;
      
      if (explicitDeviceId) {
        device = await prisma.device.findFirst({
          where: { id: explicitDeviceId, userId: user.id }
        });
      }
      
      if (!device) {
        device = await prisma.device.findFirst({
          where: {
            userId: user.id,
            pqPublicKey: Buffer.from(pqPublicKey, 'base64url')
          }
        });
      }
      
      // [docs/30 §30.5 WS-A] Identity material BEFORE the update — the basis for
      // the "the key really changed" decision: a normal login sends the SAME
      // key, so only a local key regeneration produces a log entry.
      const previousIdentity = device
        ? { pqPublicKey: device.pqPublicKey, signingKeyV2: device.signingKeyV2 }
        : null;

      if (device) {
          device = await prisma.device.update({
              where: { id: device.id },
              data: { 
                lastActiveAt: deviceActivityBucket(), 
                // Update hardware binding
                fingerprint: fingerprint || device.fingerprint,
                installationTag: installationId ? deviceInstallationTag(installationId) : device.installationTag,
                // Update keys in case they were regenerated locally
                pqPublicKey: Buffer.from(pqPublicKey, 'base64url'),
                signingKeyV2: Buffer.from(signingKeyV2, 'base64url'), 
                encryptedPrivateKey: Buffer.from(encryptedPrivateKey, 'utf8'), 
                nameSealed: await sealAtRest(deviceName || getGenericDeviceName(req.headers['user-agent']))
              }
          });
      } else {
          device = await prisma.device.create({
            data: {
              userId: user.id,
              pqPublicKey: Buffer.from(pqPublicKey, 'base64url'),
              signingKeyV2: Buffer.from(signingKeyV2, 'base64url'),
              encryptedPrivateKey: Buffer.from(encryptedPrivateKey, 'utf8'),
              nameSealed: await sealAtRest(deviceName || getGenericDeviceName(req.headers['user-agent'])),
              fingerprint: fingerprint || null,
              installationTag: installationId ? deviceInstallationTag(installationId) : null
            }
          });
      }
      activeDeviceId = device.id;
      activeEncryptedPrivateKey = device.encryptedPrivateKey ? Buffer.from(device.encryptedPrivateKey).toString('utf8') : '';

      // [docs/30 §30.5 WS-A] Identity keys that change on the login path MUST be
      // visible in the log. Ownership of the identifier is proven here by the
      // login itself: `usernameHash` from the body is used by
      // `identifierLookupCandidates` to find this account, and the password was
      // verified above.
      identityChanged = identityKeysChanged(previousIdentity, {
        pqIdentityKey: Buffer.from(pqPublicKey, 'base64url'),
        signingKeyV2: Buffer.from(signingKeyV2, 'base64url'),
      });
      // A new device (no row yet) or changed identity keys change the PIR record
      // (the snapshot uses the last device).
      if (!previousIdentity || identityChanged) {
        void markPirSnapshotDirty('login-device')
      }

      if (identityChanged) {
        void publishIdentityKeyChange({
          userId: user.id,
          usernameHash,
          pqIdentityKey: Buffer.from(pqPublicKey, 'base64url'),
          signingKeyV2: Buffer.from(signingKeyV2, 'base64url'),
        });
      }

    } else {
      if (explicitDeviceId) {
          const device = user.devices.find(d => d.id === explicitDeviceId);
          
          // SECURITY CHECK: If device exists but fingerprint MISMATCHES, 
          // it means the browser data (LocalStorage) was cloned to a different hardware.
          if (device && device.fingerprint && fingerprint && device.fingerprint !== fingerprint) {
              // Tolerance: when the installation anchor still matches, allow a
              // fingerprint update. [docs/28 Tier 1.5] the column stores a TAG →
              // compare the tagged value.
              if (device.installationTag && installationId && device.installationTag === deviceInstallationTag(installationId)) {
                  await prisma.device.update({
                      where: { id: device.id },
                      data: { fingerprint, lastActiveAt: deviceActivityBucket() }
                  });
                  activeDeviceId = device.id;
              } else {
                  console.warn(`[Security] Hardware/Anchor mismatch for device ${explicitDeviceId}. Forcing recovery flow.`);
                  activeDeviceId = ''; 
              }
          } else {
              if (!device) throw new ApiError(404, 'Specified device not found.');
              activeDeviceId = device.id;
              activeEncryptedPrivateKey = device.encryptedPrivateKey ? Buffer.from(device.encryptedPrivateKey).toString('utf8') : '';
              
              // Update last active and sync IDs if missing
              await prisma.device.update({ 
                where: { id: device.id }, 
                data: { 
                  lastActiveAt: deviceActivityBucket(),
                  fingerprint: fingerprint || device.fingerprint,
                  installationTag: installationId ? deviceInstallationTag(installationId) : device.installationTag
                } 
              });
          }
      }

      // If no valid device ID found (either not provided or failed fingerprint check)
      if (!activeDeviceId) {
          if (user.devices.length === 0) throw new ApiError(404, 'No device found. Please recover your account.');
          
          // DO NOT blindly pick the first device! 
          // If we are here, it means this is a new device or the fingerprint mismatched.
          // We must force the client into the recovery flow to establish a new device identity.
          activeDeviceId = '';
          activeEncryptedPrivateKey = '';
      }
    }

    const safeUser = { id: user.id, usernameHash: user.usernameHash, shareId: await ensureUserShareId(user), encryptedProfile: user.encryptedProfile, isVerified: user.isVerified, role: user.role, subscriptionTier: user.subscriptionTier }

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
})

/**
 * Endpoint that issues a temporary JWT to a Guest (Burner Chat).
 * No password, no permanent registration.
 */
// [AUDIT 2026-10-24] A guest = a new identity + a new rate-limit bucket, so
// creation must be capped per IP (see `burnerLimiter`).
router.post('/burner', burnerLimiter, async (req, res, next) => {
  try {
    // [AUDIT PASS 6 — N6-02] The guest id is the JWT `sub` and the relay routing
    // key, and a guest deliberately has no User/Device row (no DB uniqueness
    // check). It used to be only 8 hex chars (32 bits): at ~10,000 guests the
    // collision chance was already ~1.2% (50% at ~77,000), and two guests with
    // the same id shared a relay channel (content stays E2EE, but
    // metadata/addressing leaks). Use a full UUID — `burnerLimiter` already caps
    // creation, so length is not the cost.
    const guestId = `guest_${crypto.randomUUID()}`;
    // [AUDIT PASS 6 — N6-02] guest device id: full UUID, same reason as
    // `guestId` above (this id is also used as the relay `device_id`).
    const guestDeviceId = `burner_${crypto.randomUUID()}`;
    
    // Issue the token with role GUEST
    const tokens = await issueTokens({ id: guestId, role: 'GUEST' }, guestDeviceId, req);
    setAuthCookies(res, tokens);
    
    res.json({
      accessToken: tokens.access,
      user: {
        id: guestId,
        role: 'GUEST',
        usernameHash: 'anonymous_guest'
      },
      deviceId: guestDeviceId
    });
  } catch (e) { next(e) }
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
      // [BURNER GUEST] A guest refresh token is indeed NEVER persisted (see
      // issueTokens) → "not found" here is normal for the /drop page.
      // Do NOT clear the cookie: `at` is still valid and
      // `GET /api/auth/transport-ticket` needs that cookie; clearing it means the
      // burner uplink never comes up.
      if (isEphemeralGuestSubject(payload.sub)) {
        throw new ApiError(401, 'Guest sessions are ephemeral and cannot be refreshed.');
      }
      // Token doesn't exist in DB at all — either never existed or was fully deleted.
      // Clear cookies and require re-login.
      clearAuthCookies(res)
      throw new ApiError(401, 'Refresh token not found. Please login again.');
    }

    // --- REUSE DETECTION ---
    // A presented token that was already revoked/replaced is a duplicate of a
    // rotation. This can be EITHER a genuine reuse attack (stolen token replayed)
    // OR a benign concurrent/duplicate request from the same browser — e.g. the
    // main app tab and the burner "/drop" tab both bootstrap and refresh with the
    // SAME httpOnly `rt` cookie at the same instant. We must NOT brick the whole
    // session family for the benign case.
    if (basis.revokedAt || basis.replacedById) {
      // [BUGFIX 2026-10-18] Previously: a 5-second tolerance based on
      // `now - newest.createdAt`. A reasonable client retry (30 s request
      // timeout + backoff, a frozen tab) missed that window → the family was
      // revoked → `force_logout` to EVERY device → the user logged themselves out
      // with `/login?reason=revoked`.
      // Now the decision comes from a pure helper (utils/refreshReplay.ts):
      //   session_ended → the family is already dead, a plain 401 without
      //                   alarm/broadcast;
      //   benign        → a direct successor inside the tolerance window;
      //   reuse         → a genuinely old token outside the chain → revoke.
      // [AUDIT P17-01] Tip = a token that is still alive (`revokedAt: null`).
      // The `replacedById: null` filter that used to be here was wrong: a rotated
      // token always stores its predecessor in that column, so the query only
      // found the first token (already revoked) or nothing at all — the `benign`
      // classification was never reached and a normal retry was treated as
      // `session_ended`/`reuse`.
      const tip = await loadLiveRefreshTip(
        prisma as unknown as RefreshReplayDb,
        basis.familyId,
        basis.deviceId,
      );

      const graceMs = refreshReplayGraceMs();
      const decision = classifyRefreshReplay({
        presentedId: basis.id,
        tip,
        now: Date.now(),
        graceMs,
      });

      if (decision === 'benign' && tip) {
        // Benign: another tab/window (or a retry after a lost response) already
        // rotated this token. Reload the full tip row (the classification loader
        // deliberately reads only id/predecessor/time) and continue the chain.
        const successor = await prisma.refreshToken.findUnique({ where: { id: tip.id } });
        if (!successor) {
          clearAuthCookies(res);
          throw sessionEndedError();
        }
        console.info(`[Auth] Concurrent refresh detected (token superseded within ${graceMs}ms) — continuing session.`);
        basis = successor;
      } else if (decision === 'session_ended') {
        // No live token: this session really ended (logout in another tab,
        // session revocation, cleanup). Do not alarm and do not broadcast
        // `force_logout` — there is no live session to protect, and that
        // broadcast is what used to log out other still-valid devices.
        console.info(`[Auth] Refresh with token from an ended session (family already revoked) — 401 without alarm.`);
        clearAuthCookies(res);
        throw sessionEndedError();
      } else {
        console.warn(`[Security] Refresh token reuse detected! Device: ${basis.deviceId.slice(0, 8)}…, Family: ${basis.familyId}`);

        // Revoke ALL tokens in this family (compromise containment) + Redis blacklist
        await revokeFamily(basis.familyId)

        // Clear cookies
        clearAuthCookies(res)

        // [BUGFIX 2026-10-18] Scope to the replaying device. Previously the event
        // had no deviceId → every socket of the user (including other devices
        // whose sessions were still valid) logged out too.
        try {
          const { emitEventToUser } = await import('../network/redisBridge.js');
          await emitEventToUser(
            payload.sub,
            'force_logout',
            { reason: 'session_hijacked', deviceId: basis.deviceId },
            basis.deviceId,
          );
        } catch (_e) {}

        throw new ApiError(401, 'Refresh token reuse detected. All sessions in this family have been revoked for security.');
      }
    }

    if (basis.expiresAt < new Date()) {
      clearAuthCookies(res)
      throw new ApiError(401, 'Refresh token expired')
    }

    const user = await prisma.user.findUnique({ where: { id: payload.sub } })
    if (!user) throw new ApiError(401, 'User not found')
    // [docs/43 §43.16.4 R3] The message stays generic; the reason code is sent separately.
    if (user.bannedAt) throw new ApiError(403, 'ACCESS DENIED: Your account has been suspended.')

    // --- PROPER ROTATION WITH FAMILY CHAIN ---
    // [AUDIT P18-01] Revoke the old token + create the new one in ONE
    // transaction. Previously two separate writes: a process that died between
    // them left the family with no live token, so a legitimate user always got
    // `session_ended` and had to log in again. The update still runs first inside
    // the same transaction.
    const newJtiValue = newJti();
    const access = signAccessToken({ id: user.id, role: user.role, deviceId: basis.deviceId, jti: newJti() });
    const refresh = signRefreshToken({ sub: user.id, jti: newJtiValue, deviceId: basis.deviceId })

    await prisma.$transaction([
      prisma.refreshToken.update({
        where: { jti: basis.jti },
        data: { revokedAt: new Date() }
      }),
      prisma.refreshToken.create({
        data: {
          jti: newJtiValue,
          familyId: basis.familyId,
          deviceId: basis.deviceId,
          expiresAt: refreshExpiryDate(),
          replacedById: basis.id // Link to the previous token in the chain
        }
      }),
    ]);

    // Update Redis active device
    // [ROBUSTNESS] Parity with issueTokens: invalidate when the device changes.
    try {
      const activeDeviceKey = identityKey('active_device', user.id);
      const prevDevice = await redisClient.get(activeDeviceKey);
      if (prevDevice !== basis.deviceId) {
        await redisClient.setEx(activeDeviceKey, 86400 * 30, basis.deviceId);
        await invalidateActiveDeviceCache(user.id, redisClient);
      } else {
        await redisClient.setEx(activeDeviceKey, 86400 * 30, basis.deviceId);
      }
    } catch (_e) {}

    setAuthCookies(res, { access, refresh });
    res.json({ ok: true, accessToken: access });
  } catch (e) {
    next(e)
  }
})

router.get('/recover/challenge', authLimiter, async (req, res, next) => {
  try {
    const { identifier } = req.query;
    if (!identifier || typeof identifier !== 'string') throw new ApiError(400, "Identifier is required.");
    const sodium = await getSodium();
    const nonce = sodium.to_hex(sodium.randombytes_buf(32));
    // [docs/28 Tier 0 — D6/D14] The nonce is keyed by the PEPPERED identifier —
    // Redis is also an artifact that must survive a dump (it must not carry the
    // raw identifier).
    await redisClient.setEx(`recover_nonce:${pepperedIdentifier(identifier)}`, 300, nonce);
    res.json({ nonce });
  } catch (e) { next(e); }
});

router.post('/recover', authLimiter, zodValidate({
  body: z.object({
    identifier: z.string().min(10),
    newPassword: z.string().min(8),
    newEncryptedKeys: z.string(),
    pqPublicKey: validateKey(1216),
    signingKeyV2: validateKey(ML_DSA_65_PUBLIC_KEY_BYTES),
    // [PQ-only 2026-10-23] `signature` (Ed25519) is still accepted shape-wise so
    // an old client does not hit a 400 schema error, but it is NOT verified.
    signature: z.string().optional(),
    signatureV2: z.string().optional(),
    timestamp: z.number(),
    nonce: z.string()
  })
}), async (req, res, next) => {
  try {
    const { identifier: usernameHash, newPassword, newEncryptedKeys, pqPublicKey, signingKeyV2, signatureV2, timestamp, nonce } = req.body;

    const now = Date.now();
    if (Math.abs(now - timestamp) > 5 * 60 * 1000) throw new ApiError(400, "Recovery request expired.");

    // Key candidates: [peppered, submitted value] — resilient to a client
    // sending a different form between /recover/challenge and /recover/verify
    // (raw Argon2id or the peppered hash echoed back by the server).
    // [AUDIT recovery replay] GETDEL: atomic read + delete. Two parallel requests
    // with the same nonce must not both pass.
    const cachedNonce = await consumeRecoveryNonce(
      { getDel: (key) => redisClient.getDel(key) },
      identifierLookupCandidates(usernameHash),
    );
    if (!cachedNonce || cachedNonce !== nonce) throw new ApiError(401, "Invalid or expired recovery challenge.");

    const user = await prisma.user.findFirst({
      where: { usernameHash: { in: identifierLookupCandidates(usernameHash) } },
      include: { devices: true }
    });
    if (!user || user.devices.length === 0) throw new ApiError(404, "User not found or invalid keys.");

    const { getSodium } = await import('../lib/sodium.js');
    const sodium = await getSodium();
    const messageString = `${usernameHash}:${timestamp}:${nonce}:${newPassword}:${newEncryptedKeys}:${pqPublicKey}:${signingKeyV2}`;
    const messageBytes = Buffer.from(messageString, 'utf-8');
    // [PQ v2 Phase 1.5 step 9] Recovery can be signed with ML-DSA (v1 is still accepted).
    let signatureV2Bytes: Uint8Array | null = null;
    if (signatureV2) {
        try {
            signatureV2Bytes = sodium.from_base64(signatureV2, sodium.base64_variants.URLSAFE_NO_PADDING);
        } catch {
            throw new ApiError(400, "Invalid v2 recovery signature encoding.");
        }
    }

    // [PQ-only 2026-10-23] Recovery MUST be signed with ML-DSA (v2). Ed25519 v1
    // signatures are no longer verified — `signature` is still accepted in the
    // body only so an old client gets a clear 401, not a 400 schema error.
    if (!signatureV2Bytes) {
        throw new ApiError(401, "Recovery signatureV2 (ML-DSA) is required.");
    }
    let isValid = false;
    for (const device of user.devices) {
        if (!device.signingKeyV2) continue;
        try {
            if (verifyMlDsaSignature({
                signature: signatureV2Bytes,
                message: new Uint8Array(messageBytes),
                publicKey: new Uint8Array(device.signingKeyV2),
                domain: PQ_V2_DOMAINS.RECOVERY,
            })) {
                isValid = true;
                break;
            }
        } catch(e) { console.warn("[Auth] Recovery v2 signature verification error:", e); }
    }

    if (!isValid) throw new ApiError(401, "Cryptographic signature verification failed.");

    if (!newEncryptedKeys) {
      throw new ApiError(400, 'Missing required encrypted private keys.');
    }

    const passwordHash = await hashPassword(newPassword);

    const fingerprint = indexDeviceFingerprint(req.headers['x-nyx-fingerprint']);
    const _iid = req.headers['x-nyx-installation-id'];
    const installationId = typeof _iid === 'string' ? _iid : undefined;

    // [docs/28 Tier 1.5] seal/tag are computed BEFORE the array transaction (the value is static).
    const recoveredDeviceNameSealed = await sealAtRest('Recovered Device');
    const recoveredInstallationTag = installationId ? deviceInstallationTag(installationId) : null;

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
    ]);

    // [AUDIT recovery stale] The old device is deleted, but peers can still read
    // the old bundle from the Redis cache for up to an hour and PIR still holds
    // the old record. Both must be dropped BEFORE the recovery response.
    try {
      await Promise.all([
        redisClient.del(identityKey('cache:keys:bundle', user.id)),
        redisClient.del(identityKey('cache:keys:public', user.id)),
      ]);
    } catch (cacheError) {
      console.warn('[Auth] Failed to invalidate key caches after recovery:', cacheError);
    }
    void markPirSnapshotDirty('recovery');

    // [docs/30 §30.5 WS-A] Account recovery = new identity keys → must be visible
    // in the KT log. `usernameHash` here is the client's `identifier`; when the
    // client sends a peppered form (not the raw 32-byte Argon2id), the entry is
    // skipped with a warning — the server cannot derive the search key from the
    // pepper.
    void publishKeyTransparencyEntry({
      usernameHash,
      pqIdentityKey: Buffer.from(pqPublicKey, 'base64url'),
      signingKeyV2: Buffer.from(signingKeyV2, 'base64url'),
      keyVersion: KT_KEY_VERSION_RECOVERY,
      updatedAtDay: Math.floor(dayBucket().getTime() / 86_400_000),
    });

    // [AUDIT recovery] Terminate the old sessions explicitly. Devices/refresh
    // tokens are deleted, but old access tokens are still signed and old sockets
    // stay alive until the new device connects. This watermark kills access
    // tokens with an `iat` before recovery; KICK closes the old sockets.
    try {
      await redisClient.setEx(
        identityKey('tokens_revoked_after', user.id),
        16 * 60,
        String(Math.floor(Date.now() / 1000)),
      );
    } catch (revokeErr) {
      console.warn('[Auth] Failed to set recovery revocation watermark:', revokeErr);
    }

    // Recovery is the moment a lost or stolen device must stop working. The
    // watermark only covers JWTs; message access uses membership tokens, so
    // their epoch has to move as well or the old device keeps reading and
    // sending for up to 7 days.
    await revokeConversationTokens(prisma, user.id).catch((e: unknown) => {
      console.error('[recover] failed to bump conversation token epochs:', e)
      return 0
    })

    const tokens = await issueTokens(updatedUser, newDevice.id, req);    
    try {
      const { emitEventToUser, sendJsonToUser } = await import('../network/redisBridge.js');
      await emitEventToUser(user.id, 'force_logout', { reason: 'account_recovered' });
      await sendJsonToUser(user.id, TransportOpCode.KICK, { reason: 'ACCOUNT_RECOVERED' });
    } catch (kickErr) {
      console.error('[Auth] Failed to kick sessions after recovery:', kickErr);
    }
    setAuthCookies(res, tokens);
    res.json({ message: "Account recovered successfully.", accessToken: tokens.access });
  } catch (e) { next(e); }
});

// ===========================================================================
// [LINK 2026-10-18] Pairing a new device over QR — server side.
// ===========================================================================
//
// Before this only half the feature existed (`auth:request_linking_qr` created a
// token and emitted a QR nobody could use). Now:
//   POST /api/auth/link/claim     (public) → burn the token, create pending
//   GET  /api/auth/link/status/:id (public) → pending | approved | expired
//   POST /api/auth/link/approve   (auth)   → create a Device row for the new device
//   POST /api/auth/link/deny      (auth)   → cancel
//   POST /api/auth/link/complete  (public) → { deviceId, usernameHash }
//
// `complete` deliberately does NOT issue a session token: the client then uses
// the existing `/login` flow (password verification + local key decryption), so
// there is only ONE session-creation path — no second token path to audit. The
// new device's private keys are created & encrypted on the client; the server
// only stores the encrypted bundle (same as /register).

const linkStore: LinkingStore = {
  get: (key) => redisClient.get(key),
  setEx: (key, ttlSeconds, value) => redisClient.setEx(key, ttlSeconds, value),
  del: async (...keys) => {
    if (keys.length === 0) return 0;
    return redisClient.del(keys);
  },
  // [audit F-11] Atomic read-and-burn for the QR token (check-then-delete can race).
  getDel: (key) => redisClient.getDel(key),
};

const linkSealer: LinkingSealer = { seal: sealAtRest, open: openAtRest };

router.post('/link/claim', authLimiter, zodValidate({
  body: z.object({
    token: z.string().regex(LINK_TOKEN_PATTERN),
    pqPublicKey: validateKey(1216),
    signingKeyV2: validateKey(ML_DSA_65_PUBLIC_KEY_BYTES),
    encryptedPrivateKey: z.string().min(1),
    deviceName: z.string().max(64).optional(),
    // [SEC 2026-12-03] Secret QR MAC over the public keys above. The server
    // cannot create/verify it (`s` is never sent to the server); the value is
    // only forwarded to the old device, which rejects a mismatch.
    linkTag: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  })
}), async (req, res, next) => {
  try {
    const { token, pqPublicKey, signingKeyV2, encryptedPrivateKey, deviceName, linkTag } = req.body;

    // One-time token: burned even if the next step fails. Without this, a token
    // that was once visible (e.g. a QR screenshot) could be reused.
    const owner = await consumeLinkToken(linkStore, linkSealer, token);
    if (!owner) throw new ApiError(401, 'Invalid or expired linking token.');

    // The hardware binding comes from the NEW device (this claim request), not
    // from the approving device — if swapped, the next login on the new device
    // would be treated as a "hardware mismatch" and forced into recovery.
    const newDeviceInstallationId = typeof req.headers['x-nyx-installation-id'] === 'string'
      ? req.headers['x-nyx-installation-id']
      : undefined;

    const pendingId = await createPendingLink(linkStore, linkSealer, {
      userId: owner.userId,
      requestDeviceId: owner.deviceId,
      deviceName: deviceName || undefined,
      pqPublicKey,
      signingKeyV2,
      encryptedPrivateKey,
      fingerprint: indexDeviceFingerprint(req.headers['x-nyx-fingerprint']),
      installationTag: newDeviceInstallationId ? deviceInstallationTag(newDeviceInstallationId) : null,
      linkTag,
    });

    // Notify the device showing the QR (scoped to its deviceId). A relay failure
    // is no reason to fail the claim — the new device keeps polling.
    try {
      await sendJsonToUser(owner.userId, TransportOpCode.KEY_SYNC, {
        event: 'auth:linking_request',
        data: {
          pendingId,
          deviceName: deviceName || 'New Device',
          // [docs/40] The new device's X-Wing key MUST reach the old device:
          // the history archive is sealed to this key (`pq_box_seal_v2`). Without
          // this field the old device has no target for the archive key and the
          // history feature cannot work. Public key, not a secret.
          pqPublicKey,
          signingKeyV2,
          // The old device needs the token to find the QR's secret `s` (the token
          // is known only to the old device + server).
          linkToken: token,
          linkTag,
        },
      }, false, owner.deviceId || undefined);
    } catch (notifyError) {
      console.warn('[Link] Failed to send auth:linking_request:', notifyError);
    }

    res.json({ pendingId });
  } catch (e) { next(e) }
});

// [docs/40 §40.4] The status also carries history archive readiness. A new device
// MUST wait for `history !== 'preparing'` before `complete`: its login revokes the
// old device's sessions, and an upload still in flight would be cut off midway.
router.get('/link/status/:pendingId', authLimiter, async (req, res, next) => {
  try {
    const pendingId = req.params.pendingId;
    if (typeof pendingId !== 'string' || pendingId.length < 8) throw new ApiError(400, 'pendingId is required.');
    const state = await getLinkState(linkStore, pendingId);
    if (state !== 'approved') return res.json({ state, history: 'none' });

    const deviceId = await getApprovedDeviceId(linkStore, pendingId);
    let history: 'none' | 'preparing' | 'ready' = 'none';
    if (deviceId) {
      if (await readHistoryState(linkStore, linkSealer, deviceId)) {
        history = 'ready';
      } else if (await hasHistoryIntent(linkStore, deviceId)) {
        // The old device committed to the upload but is not `ready` yet.
        history = 'preparing';
      }
    }
    res.json({ state, history });
  } catch (e) { next(e) }
});

router.post('/link/approve', requireAuth, zodValidate({
  body: z.object({
    pendingId: z.string().min(8),
    // [docs/40] The old device commits to sending the history archive after
    // approve. Without this flag the new device goes straight to `complete` (the
    // old behavior).
    expectHistory: z.boolean().optional(),
  })
}), async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Unauthorized');
    const { pendingId, expectHistory } = req.body as { pendingId: string; expectHistory?: boolean };

    const pending = await readPendingLink(linkStore, linkSealer, pendingId);
    if (!pending) throw new ApiError(404, 'Link request not found or expired.');
    // Approval is only valid from the account that owns the pending request — any
    // old device of that user may approve (the token already proved ownership).
    if (pending.userId !== req.user.id) throw new ApiError(403, 'This link request belongs to another account.');
    if (await getLinkState(linkStore, pendingId) !== 'pending') {
      throw new ApiError(409, 'Link request has already been handled.');
    }

    const device = await prisma.device.create({
      data: {
        userId: pending.userId,
        pqPublicKey: Buffer.from(pending.pqPublicKey, 'base64url'),
        signingKeyV2: Buffer.from(pending.signingKeyV2, 'base64url'),
        encryptedPrivateKey: Buffer.from(pending.encryptedPrivateKey, 'utf8'),
        nameSealed: await sealAtRest(pending.deviceName || 'Linked Device'),
        // Binding belongs to the NEW DEVICE (collected at claim time).
        fingerprint: pending.fingerprint || null,
        installationTag: pending.installationTag || null,
      }
    });

    const approved = await approvePendingLink(linkStore, linkSealer, pendingId, req.user.id, device.id);
    if (!approved) {
      // Race: another approve won first → do not leave an orphan device.
      await prisma.device.delete({ where: { id: device.id } }).catch(() => {});
      throw new ApiError(409, 'Link request has already been handled.');
    }

    if (expectHistory) {
      // [docs/40 §40.4] Signal to the new device: `status.history` becomes
      // `preparing` until `ready`. The new device waits (max 60 s) so the upload
      // is not cut off by the login that revokes this device's session.
      await markHistoryIntent(linkStore, device.id);
    }

    // The linked device may become the last device in this user's PIR record.
    void markPirSnapshotDirty('device-link')

    // [docs/30 §30.5 WS-A] New device identity keys = a change that must be
    // visible in the KT log (parity with a login that regenerates keys).
    try {
      const owner = await prisma.user.findUnique({
        where: { id: pending.userId },
        select: { usernameHash: true }
      });
      if (owner?.usernameHash) {
        void publishIdentityKeyChange({
          userId: pending.userId,
          usernameHash: owner.usernameHash,
          pqIdentityKey: Buffer.from(pending.pqPublicKey, 'base64url'),
          signingKeyV2: Buffer.from(pending.signingKeyV2, 'base64url'),
        });
      }
    } catch (ktError) {
      console.warn('[Link] Failed to publish a KT entry for the new device:', ktError);
    }

    res.json({ ok: true, deviceId: device.id });
  } catch (e) { next(e) }
});

router.post('/link/deny', requireAuth, zodValidate({
  body: z.object({ pendingId: z.string().min(8) })
}), async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Unauthorized');
    const { pendingId } = req.body;
    const pending = await readPendingLink(linkStore, linkSealer, pendingId);
    if (!pending) throw new ApiError(404, 'Link request not found or expired.');
    if (pending.userId !== req.user.id) throw new ApiError(403, 'This link request belongs to another account.');
    await denyPendingLink(linkStore, pendingId);
    res.json({ ok: true });
  } catch (e) { next(e) }
});

router.post('/link/complete', authLimiter, zodValidate({
  // The password is verified HERE too (not only in the following /login):
  // `takeApprovedLink` burns the state, so without this check a password typo
  // would consume the link and leave a Device row that is never used.
  // Verify first → then burn the state.
  body: z.object({ pendingId: z.string().min(8), password: z.string().min(1) })
}), async (req, res, next) => {
  try {
    const { pendingId, password } = req.body;

    if (await getLinkState(linkStore, pendingId) !== 'approved') {
      throw new ApiError(409, 'Link request is not approved or has expired.');
    }
    const pending = await readPendingLink(linkStore, linkSealer, pendingId);
    if (!pending) throw new ApiError(409, 'Link request is not approved or has expired.');

    const user = await prisma.user.findUnique({
      where: { id: pending.userId },
      select: { usernameHash: true, bannedAt: true, passwordHash: true }
    });
    if (!user) throw new ApiError(404, 'Account not found.');
    if (user.bannedAt) throw new ApiError(403, 'ACCESS DENIED: Your account has been suspended.');
    if (!await verifyPassword(password, user.passwordHash)) {
      throw new ApiError(401, 'Invalid credentials');
    }

    const taken = await takeApprovedLink(linkStore, linkSealer, pendingId);
    if (!taken) throw new ApiError(409, 'Link request is not approved or has expired.');

    // No session token here — the client continues with POST /login using the
    // account password + the local keys it just created.
    res.json({ deviceId: taken.deviceId, usernameHash: user.usernameHash });
  } catch (e) { next(e) }
});

router.post('/logout-all', requireAuth, async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Unauthorized');
    const userDevices = await prisma.device.findMany({ where: { userId: req.user.id }, select: { id: true } });
    const deviceIds = userDevices.map(d => d.id);
    
    // Fetch active tokens BEFORE updating them (for Redis blacklist)
    const tokensToRevoke = await prisma.refreshToken.findMany({
      where: { deviceId: { in: deviceIds }, revokedAt: null },
      select: { jti: true, expiresAt: true }
    });
    
    // Use updateMany to set revokedAt instead of deleteMany to preserve audit trail
    const updated = await prisma.refreshToken.updateMany({
      where: { deviceId: { in: deviceIds }, revokedAt: null },
      data: { revokedAt: new Date() }
    });

    // [review 2026-12-11] Message access is token-based and never sees the
    // revoked JWT, so refresh-token revocation alone leaves every sealed member
    // token valid. Bump the epoch so a retired device answers TOKEN_EPOCH_STALE
    // and cannot recover (the epoch lookup itself needs a JWT). The tokens are
    // already revoked at this point, so a failure here is logged, not fatal: a
    // 500 would tell the caller the logout did not happen when it did.
    await revokeConversationTokens(prisma, req.user.id).catch((e: unknown) => {
      console.error('[logout-all] failed to bump conversation token epochs:', e)
      return 0
    });

    // Blacklist all revoked tokens in Redis
    for (const t of tokensToRevoke) {
      const expiresIn = Math.floor((new Date(t.expiresAt).getTime() - Date.now()) / 1000);
      if (expiresIn > 0) {
        await redisClient.setEx(`revoked_jti:${t.jti}`, expiresIn, '1').catch(() => {});
      }
    }
    
    clearAuthCookies(res)

    // Clear active device cache from Redis
    // [ROBUSTNESS] Also drop the 60s local cache on every instance.
    try {
      await redisClient.del(identityKey('active_device', req.user.id));
      await invalidateActiveDeviceCache(req.user.id, redisClient);
    } catch (_re) {}

    // [AUDIT 2026-10-24] Revoking tokens alone does NOT close live sessions: the
    // realtime relay does not read the blacklist per frame, so an already open
    // socket keeps sending & receiving after "All N sessions terminated". Mirror
    // `DELETE /api/sessions/:jti` (routes/sessions.ts): notify the client, then
    // close its socket.
    try {
      const { emitEventToUser, sendJsonToUser } = await import('../network/redisBridge.js');
      await emitEventToUser(req.user.id, 'force_logout', { reason: 'logout_all' });
      await sendJsonToUser(req.user.id, TransportOpCode.KICK, { reason: 'LOGOUT_ALL' });
    } catch (err) {
      console.error('[Auth] Failed to send KICK/force_logout for logout-all:', err);
    }

    res.json({ message: `All ${updated.count} sessions terminated.` });
  } catch (e) { next(e); }
});

/**
 * [docs/35 Phase 3] Issue an OHTTP token for carriage inside the envelope.
 *
 * This endpoint stays behind the cookie + CSRF (not the OHTTP path), because its
 * purpose is precisely to OBTAIN a token using a valid session. After that, the
 * token sent through the relay carries no client network identity.
 */
router.post('/ohttp-token', authLimiter, requireAuth, (req, res) => {
  // Feature off = the endpoint does not exist, not 403: a normal deployment must
  // not advertise this path at all.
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
    jti: newJti(),
  })
  incCounter(OHTTP_OPS, { route: 'token', result: 'ok' })
  res.json({ token, expiresInSeconds: OHTTP_TOKEN_TTL_SEC })
})

router.post('/logout', async (req, res) => {
  // Express 5 leaves `req.body` undefined when the caller sends no JSON body;
  // logout must still clear the cookie in that case.
  const { endpoint } = req.body ?? {}
  if (endpoint) {
    // [docs/28 Tier 1.5 / D10] the endpoint is stored SEALED → look it up with the seal.
    // [docs/43 §43.3.3] One format/active key: a single deterministic value.
    try { await prisma.pushSubscription.deleteMany({ where: { endpointSealed: await sealAtRest(endpoint) } }) } catch (_e) {}
  }
  try {
    const payload = verifyTypedToken(String(req.cookies?.rt || ''), ['refresh'])
    // [AUDIT PASS 6 — N6-01] Filled only when the refresh token is in the DB;
    // used to direct the kick at this device only (see the planner).
    let loggedOutDeviceId: string | null = null;
    if (payload && typeof payload === 'object' && 'jti' in payload && typeof payload.jti === 'string') {
      // Find the token to get its familyId
      const stored = await prisma.refreshToken.findUnique({ where: { jti: payload.jti } });
      
      if (stored) {
        // Revoke ALL tokens in this family + Redis blacklist (paralel)
        await revokeFamily(stored.familyId);
        loggedOutDeviceId = stored.deviceId;
      } else {
        // Fallback: revoke just this JTI
        await prisma.refreshToken.updateMany({ where: { jti: payload.jti }, data: { revokedAt: new Date() } });
      }
      
      // Clear the active-device cache if the user is known, including the local
      // 60 s cache on every process.
      if (payload.sub) {
        try {
          await redisClient.del(identityKey('active_device', payload.sub));
          await invalidateActiveDeviceCache(payload.sub, redisClient);
        } catch (_re) {}

        // Message access is token-based and never reads the JWT, so revoking the
        // refresh family alone leaves this device's sealed membership tokens
        // valid. Bump their epoch exactly like `logout-all` does; the device has
        // no JWT left to re-sync them, so it is locked out.
        await revokeConversationTokens(prisma, payload.sub).catch((e: unknown) => {
          console.error('[logout] failed to bump conversation token epochs:', e)
          return 0
        })
      }

      // [AUDIT PASS 6 — N6-01] Revoking tokens alone does NOT close live sockets:
      // the relay does not check the blacklist per frame, so an open socket keeps
      // sending & receiving after "logged out". Match `DELETE /api/sessions/:jti`,
      // but ONLY for this device — the planner returns `null` when the `deviceId`
      // is unknown, because a kick without `deviceId` = log out every device.
      const kick = planDeviceLogoutKick({
        userId: payload.sub,
        deviceId: loggedOutDeviceId,
        reason: 'logout',
      });
      if (kick) {
        try {
          const { emitEventToUser, sendJsonToUser } = await import('../network/redisBridge.js');
          await emitEventToUser(kick.userId, 'force_logout', { reason: kick.reason, deviceId: kick.deviceId }, kick.deviceId);
          await sendJsonToUser(kick.userId, TransportOpCode.KICK, { reason: 'LOGOUT', deviceId: kick.deviceId }, false, kick.deviceId);
        } catch (err) {
          console.error('[Auth] Failed to send KICK/force_logout for logout:', err);
        }
      }
    }
  } catch (_e) {}
  clearAuthCookies(res)
  res.json({ ok: true })
})

router.get('/pow/challenge', requireAuth, async (req, res, next) => {
  try {
    const sodium = await getSodium();
    const salt = sodium.to_hex(sodium.randombytes_buf(16));
    const ip = cfAwareClientIp(req);
    const userId = req.user?.id;
    const fingerprint = req.headers['x-nyx-fingerprint'];
    const instId = req.headers['x-nyx-installation-id'];

    // The rate-state identity is keyed to userId first (this route is
    // requireAuth — always present & unspoofable). Previously instId (a client
    // header) was prioritized → difficulty could be pinned to the minimum by
    // rotating `x-nyx-installation-id` per request.
    const identity = resolvePowIdentity({ userId, instId, fingerprint, ip });
    if (!identity) {
      throw new ApiError(400, 'Cannot determine client identifier for PoW challenge.');
    }
    // [docs/30 §30.12 WS-H] Key = HMAC pepper (`powRateKey`), not an unkeyed hash
    // of the raw identity: the `pow:ip`/`pow:fp` branches use low-entropy values,
    // and an unkeyed hash can be enumerated from a Redis snapshot. The key shape
    // stays deterministic, so the counter stays idempotent.
    const rateKey = powRateKey(identity);

    // Atomic INCR+EXPIRE (Lua)
    let count = Number(await redisClient.eval(`
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return current
`, { keys: [rateKey], arguments: ['86400'] }));
    if (Number.isNaN(count) || count < 0) {
        count = 0;
    }

    // AGGRESSIVE SCALING: 
    // Start at 4. 
    // Max 8 (extremely hard, takes minutes to solve).
    // Increment every 1 attempt (more aggressive than before).
    const difficulty = Math.min(4 + Math.floor(count / 1), 8);

    await redisClient.setEx(`pow:challenge:${req.user!.id}`, 300, JSON.stringify({ salt, difficulty }));

    res.json({ salt, difficulty });
  } catch (e) {
    next(e);
  }
});

router.post('/pow/verify',
  requireAuth,
  zodValidate({
    body: z.object({ nonce: z.number() })
  }),
  async (req, res, next) => {
    try {
      const { nonce } = req.body;
      const userId = req.user!.id;

      // Throttle verify per user BEFORE the Argon2 work (16 MB per attempt).
      // Atomic INCR+EXPIRE (Lua), one-hour window.
      const vCount = Number(await redisClient.eval(`
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return current
`, { keys: [`rl:powverify:${identityTag(userId)}`], arguments: ['3600'] }));
      if (!Number.isNaN(vCount) && vCount > 30) {
        throw new ApiError(429, 'Too many verification attempts. Please try again later.');
      }

      const challengeData = await redisClient.get(`pow:challenge:${userId}`);
      if (!challengeData) {
        throw new ApiError(400, 'Challenge expired or invalid. Please request a new one.');
      }

      const { salt, difficulty } = JSON.parse(String(challengeData)) as { salt: string, difficulty: number };

      // ADJUSTED DIFFICULTY MATCHING FRONTEND:
      const targetPrefix = '0'.repeat(Math.max(1, Math.floor(difficulty / 2)));

      const nonceStr = nonce.toString();
      const saltBytes = Buffer.from(salt);
      const nonceBytes = Buffer.from(nonceStr);

      // Combine salt + nonce
      const combinedSalt = Buffer.concat([saltBytes, nonceBytes]);

      // Verify with Argon2 (Node.js version)
      // Note: We use the same parameters as hash-wasm in frontend (16MB, 1 iter)
      const hashBuffer = await argon2.hash("nyx_pow_sequence", {
        salt: combinedSalt,
        type: argon2.argon2id,
        memoryCost: 16384, // 16 MB
        timeCost: 1,      // 1 iteration
        parallelism: 1,
        hashLength: 32,
        raw: true
      });

      const hash = hashBuffer.toString('hex');

      if (hash.startsWith(targetPrefix)) {
          await redisClient.del(`pow:challenge:${userId}`);
          // [AUDIT PASS 6 — N6-03] PoW only raises the trust tier; do NOT read
          // `isVerified` as "device verified" (register/WebAuthn use that meaning
          // for the same column). If the two need to be distinguished, add a
          // separate column.
          await prisma.user.update({
              where: { id: userId },
              data: { isVerified: true }
          });
          // `isVerified` ikut disalin ke record PIR (badge terverifikasi).
          void markPirSnapshotDirty('verify-pow')
          res.json({ success: true, message: 'Account verified via Proof of Work' });
      } else {
          throw new ApiError(400, 'Invalid Proof of Work. Hash does not meet difficulty target.');
      }
    } catch (e) {
      next(e);
    }
  }
);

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