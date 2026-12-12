// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
import { Router } from 'express'
import { prisma } from '../lib/prisma.js'
import { requireAuth } from '../middleware/auth.js'
import { generalLimiter } from '../middleware/rateLimiter.js'
import { z } from 'zod'
import { zodValidate } from '../utils/validate.js'
import { ApiError } from '../utils/errors.js'
import { Buffer } from 'buffer'
import { redisClient } from '../lib/redis.js'
// [docs/28 Tier 1.5 / D14] the Redis key cache uses a tag, never the raw userId.
import { identityKey, identityTag } from '../utils/redisIdentity.js'
// [docs/30 §30.5 WS-A] identity key rotation → KT log entry (identifier ownership check).
import { identityKeysChanged, publishIdentityKeyChange } from '../utils/ktIdentityLog.js'
// [docs/30 §30.9 WS-E(1)] self-hosted coturn: time-limited TURN credentials (HMAC).
import {
  buildTurnIceServers,
  isCoturnConfigured,
  mintTurnCredential,
  parseTurnUrls,
  type TurnIceServer,
} from '../utils/turnCredentials.js'
// Uses AuthJwtPayload from the shared package.
import type { AuthJwtPayload, IDeviceTemplate, IPreKeyBundle } from '@nyx/shared'
import { makeOtpkQuotaGate } from '../utils/otpkQuota.js'
import { validateEncryptedPrivateKeysPayload, toEncryptedPrivateKeyPatch } from '../utils/encryptedKeysSync.js'
// [docs/30 WS-G(4)] the device → bundle mapping is used on 3 paths; one tested util.
import {
  parseOtpkMode,
  requireBundleDevice,
  toDeviceTemplate,
  toPreKeyBundle,
  toPublicDeviceBundle,
} from '../utils/keyBundle.js'
// [docs/44 B] Paged one-time prekeys: one row per 50-key page.
import {
  claimOneTimePreKey,
  countRemainingPreKeys,
  packPreKeyPage,
} from '../utils/preKeyPage.js'
// [docs/35 Phase 1.3] Bundle v2: verify the ML-DSA-65 signature over the key material.
import {
  buildBundleV2Message,
  BUNDLE_V2_FIELD_LENGTHS,
  ML_DSA_65_SIGNATURE_BYTES,
  PQ_V2_DOMAINS,
} from '@nyx/shared'
import { verifyMlDsaSignature } from '../utils/mlDsa.js'
// [AUDIT PIR stale] A bundle upload changes the keys that go into the PIR record.
import { markPirSnapshotDirty } from '../pir/dirty.js'

// === Daily OTPK consumption quota per (requester, target) pair ===
// Atomic Lua INCR+EXPIRE — the same pattern as the other limiters in this repo.
const OTPK_QUOTA_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return current
`;

const consumeOtpkQuota = makeOtpkQuotaGate(async (key, ttlSeconds) =>
  Number(
    await redisClient.eval(OTPK_QUOTA_LUA, {
      keys: [key],
      arguments: [String(ttlSeconds)]
    })
  )
);

const router: Router = Router()

const base64UrlRegex = /^[A-Za-z0-9_-]+$/;

router.post(
  '/prekey-bundle',
  requireAuth,
  zodValidate({
    body: z.object({
      pqIdentityKey: z.string().regex(base64UrlRegex, 'Invalid pq identity key format'),
      // [Finding #2] Latest encryptedPrivateKey copy — kept in sync with the
      // uploaded bundle. Optional in the schema so old clients keep working; the
      // handler still overwrites the device column whenever the field is sent.
      encryptedPrivateKeys: z.string().min(1).max(100_000).optional(),
      // [docs/30 §30.5 WS-A] Raw Argon2id identifier (32-byte base64url) —
      // needed ONLY to write a log entry when the identity key changes (the
      // server cannot derive the search key from a peppered identifier).
      // Optional: old clients keep working, their rotation is simply not logged (`no_identifier`).
      usernameHash: z.string().regex(base64UrlRegex, 'Invalid identifier format').optional(),
      signedPreKey: z.object({
        pqKey: z.string().regex(base64UrlRegex, 'Invalid pq pre-key format'),
      }),
      signingKeyV2: z.string().regex(base64UrlRegex, 'Invalid v2 signing key format'),
      signatureV2: z.string().regex(base64UrlRegex, 'Invalid v2 signature format')
    })
  }),
  async (req, res, next) => {
    try {
      if (!req.user) throw new ApiError(401, 'Authentication required.');
      
      const authUser = req.user as AuthJwtPayload;
      if (!authUser.deviceId) throw new ApiError(400, 'Device ID missing from session.');
      
      const deviceId = String(authUser.deviceId);
      // [BUGFIX 2026-10-09] This body variable used to be named `identityKey`,
      // SHADOWING the `identityKey()` helper from utils/redisIdentity →
      // `identityKey('cache:keys:bundle', userId)` threw
      // "identityKey is not a function" and the pre-key cache was NEVER
      // invalidated (peers received a stale bundle until the 1-hour TTL expired).
      const { pqIdentityKey, signedPreKey, signingKeyV2, signatureV2, usernameHash } = req.body;

      // [docs/35 Phase 1.3] Verify the v2 bundle BEFORE touching the DB: the
      // server stores only once the ML-DSA-65 signature over the whole key
      // material checks out.
      const pqIdentityBuf = Buffer.from(pqIdentityKey, 'base64url');
      const pqSignedPreKeyBuf = Buffer.from(signedPreKey.pqKey, 'base64url');
      const signingKeyV2Buf = Buffer.from(signingKeyV2, 'base64url');
      const signatureV2Buf = Buffer.from(signatureV2, 'base64url');
      if (
        pqIdentityBuf.length !== BUNDLE_V2_FIELD_LENGTHS.pqIdentityKey ||
        pqSignedPreKeyBuf.length !== BUNDLE_V2_FIELD_LENGTHS.pqSignedPreKey ||
        signingKeyV2Buf.length !== BUNDLE_V2_FIELD_LENGTHS.signingKeyV2 ||
        signatureV2Buf.length !== ML_DSA_65_SIGNATURE_BYTES
      ) {
        throw new ApiError(400, 'Ukuran material bundle v2 tidak valid.');
      }
      const message = buildBundleV2Message({
        pqIdentityKey: pqIdentityBuf,
        pqSignedPreKey: pqSignedPreKeyBuf,
        signingKeyV2: signingKeyV2Buf,
      });
      if (
        !verifyMlDsaSignature({
          signature: signatureV2Buf,
          message,
          publicKey: signingKeyV2Buf,
          domain: PQ_V2_DOMAINS.BUNDLE,
        })
      ) {
        throw new ApiError(400, 'Tanda tangan bundle v2 tidak valid.');
      }

      // [docs/30 §30.5 WS-A] Identity material BEFORE the update — the basis for
      // deciding "the key really changed" (re-uploading the same bundle is not a rotation).
      const previousIdentity = await prisma.device.findUnique({
        where: { id: deviceId },
        select: { pqPublicKey: true, signingKeyV2: true }
      });

      // [Finding #2] Re-validate the encrypted-keys payload (defense in depth;
      // zod already validates its shape). Old clients without the field → undefined
      // → the device column is left untouched.
      const encryptedKeysPayload = validateEncryptedPrivateKeysPayload(req.body.encryptedPrivateKeys);

      await prisma.$transaction(async (tx) => {
        // 1. Drop stale pre-key pages so a rotated identity cannot inherit keys
        //    that were bound to the previous one.
        await tx.preKeyPage.deleteMany({ where: { deviceId } });

        // 2. Update or create the bundle
        await tx.preKeyBundle.upsert({
          where: { deviceId },
          update: {
            pqIdentityKey: pqIdentityBuf,
            pqKey: pqSignedPreKeyBuf,
            signatureV2: signatureV2Buf,
          },
          create: {
            deviceId,
            pqIdentityKey: pqIdentityBuf,
            pqKey: pqSignedPreKeyBuf,
            signatureV2: signatureV2Buf,
          }
        });

        // 3. Update the device identity (one PQ identity per device).
        await tx.device.update({
          where: { id: deviceId },
          data: {
            pqPublicKey: pqIdentityBuf,
            signingKeyV2: signingKeyV2Buf,
            // [Finding #2] Sync the server-side encryptedPrivateKey copy on EVERY
            // bundle upload — prevents a blind login on a new device from getting
            // a stale bundle from the old identity.
            ...(encryptedKeysPayload !== undefined && toEncryptedPrivateKeyPatch(encryptedKeysPayload))
          }
        });
      });

      // [docs/30 §30.5 WS-A] Identity key rotation MUST be visible in the log.
      // Fire-and-forget: bundle upload latency/success does not depend on the
      // log (its failure is fail-visible through `nyx_kt_writes_total{result}`).
      if (
        identityKeysChanged(previousIdentity, {
          pqIdentityKey: pqIdentityBuf,
          signingKeyV2: signingKeyV2Buf,
        })
      ) {
        void publishIdentityKeyChange({
          userId: authUser.id,
          usernameHash,
          pqIdentityKey: pqIdentityBuf,
          signingKeyV2: signingKeyV2Buf,
        });
      }

      // [AUDIT PIR stale] The PIR record holds `Device.pqPublicKey`/
      // `signingKeyV2`; without this marker a search returns the old keys
      // until another write or the daily snapshot.
      void markPirSnapshotDirty('prekey-bundle')

      res.status(201).json({ message: 'Pre-key bundle updated successfully.' });

      // Invalidate Redis cache
      try {
        const userId = authUser.id;
        // [docs/28 Tier 1.5 / D14] key suffix = tag (Redis never holds the raw userId).
        await redisClient.del(identityKey('cache:keys:bundle', userId));
        await redisClient.del(identityKey('cache:keys:public', userId));
      } catch (cacheError) {
        console.error('[Cache] Failed to invalidate bundle cache:', cacheError);
      }
    } catch (e) {
      next(e);
    }
  }
);

// === POST: Upload One-Time Pre-Keys (OTPK) ===
router.post(
  '/upload-otpk',
  requireAuth,
  zodValidate({
    body: z.object({
      keys: z.array(z.object({
        keyId: z.number(),
        pqPublicKey: z.string().regex(base64UrlRegex, 'Must be base64url'),
      })).min(1).max(100)
    })
  }),
  async (req, res, next) => {
    try {
      if (!req.user) throw new ApiError(401, 'Authentication required.')
      const authUser = req.user as AuthJwtPayload;
      const deviceId = authUser.deviceId;
      if (!deviceId) throw new ApiError(400, 'Device ID missing from session.')

      const { keys } = req.body;

      // [docs/44 B] One request stores one page. The wire shape is unchanged:
      // the client still sends keyId + pqPublicKey per key.
      const page = packPreKeyPage(keys.map((k: { keyId: number; pqPublicKey: string }) => ({
        keyId: k.keyId,
        pqPublicKey: Buffer.from(k.pqPublicKey, 'base64url'),
      })))

      // A retry of the same upload is not an error: the page is already there.
      const overlap = await prisma.preKeyPage.findFirst({
        where: {
          deviceId,
          startKeyId: { lte: page.endKeyId },
          endKeyId: { gte: page.startKeyId },
        },
        select: { id: true },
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
        // [docs/44 B] Two identical uploads can pass the overlap check together
        // (two tabs, or a retry racing the original). The unique startKeyId
        // makes the loser fail here; that is the same retry, not an error.
        if (typeof e === 'object' && e !== null && 'code' in e &&
            (e as Record<string, unknown>).code === 'P2002') {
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

// === GET: Count OTPK ===
router.get('/count-otpk', requireAuth, async (req, res, next) => {
  try {
    const authUser = req.user as AuthJwtPayload;
    const deviceId = authUser.deviceId;
    if (!deviceId) throw new ApiError(400, 'Device ID missing from session.')

    const count = await countRemainingPreKeys(deviceId)
    res.json({ count })
  } catch (e) { next(e) }
})

// === DELETE: Clear OTPK ===
router.delete('/otpk', requireAuth, async (req, res, next) => {
  try {
    const authUser = req.user as AuthJwtPayload;
    const deviceId = authUser.deviceId;
    if (!deviceId) throw new ApiError(400, 'Device ID missing from session.')

    await prisma.preKeyPage.deleteMany({ where: { deviceId } })
    res.status(204).send()
  } catch (e) { next(e) }
})

// === GET: Get ALL pre-key bundles for another user ===
router.get(
  '/prekey-bundle/:userId',
  requireAuth,
  // [docs/28 Tier 2 — B5] the user id is now a UUID (not time-ordered), not cuid.
  // The validator accepts both (old rows stay cuid) — a safe shape, unlike
  // `.cuid()`, which would reject new users.
  zodValidate({ params: z.object({ userId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/) }) }),
  async (req, res, next) => {
    try {
      const { userId } = req.params
      // [docs/35 Phase 4] `read` (PIR/preview) does not consume an OTPK, so it
      // must not cut into the consume quota — otherwise a profile preview still
      // "burns" the daily allowance without touching the OTPK pool.
      const otpkMode = parseOtpkMode(req.query.otpk)

      // Daily quota: reject BEFORE the cache/DB/OTPK-consume query (fail-closed)
      if (otpkMode === 'consume') {
        await consumeOtpkQuota((req.user as AuthJwtPayload).id, [String(userId)])
      }

      // 1. Try to get device template from Redis
      let deviceTemplate: IDeviceTemplate | null = null;
      const cacheKey = identityKey('cache:keys:bundle', String(userId));

      try {
        const cached = await redisClient.get(cacheKey);
        if (cached) {
          deviceTemplate = JSON.parse(cached);
        }
      } catch (cacheError) {
        console.error('[Cache] Redis get error in prekey-bundle:', cacheError);
      }

      // 2. Fetch from DB if not in cache
      if (!deviceTemplate) {
        const devices = await prisma.device.findMany({
          where: { userId: String(userId) },
          include: { preKeyBundle: true },
          // [docs/28 Tier 2 — B4] 15-minute bucket → deterministic tie-break.
          orderBy: [{ lastActiveAt: 'desc' }, { createdAt: 'desc' }],
          take: 1
        })

        deviceTemplate = toDeviceTemplate(requireBundleDevice(devices));

        // Save to Redis
        try {
          await redisClient.set(cacheKey, JSON.stringify(deviceTemplate), { EX: 3600 });
        } catch (cacheError) {
          console.error('[Cache] Redis set error in prekey-bundle:', cacheError);
        }
      }

      // 3. Claim one OTPK from the page store (atomic) — only in `consume`
      //    mode. [docs/35 Phase 4] The PIR/preview path uses `?otpk=read`:
      //    identity + signed pre-key without draining the peer's OTPK pool
      //    (a GET used to burn one pre-key, including network retries).
      let otpk = null;
      if (otpkMode === 'read') {
        res.json(toPreKeyBundle(deviceTemplate, null));
        return;
      }
      try {
        otpk = await claimOneTimePreKey(deviceTemplate.id)
      } catch (dbError) {
        console.error('[DB] Failed to consume OTPK:', dbError);
      }

      // 4. Combine and return. An empty OTPK pool is not a failure: the bundle
      //    is still sent without `oneTimePreKey` (previous behaviour kept, now
      //    in one implementation).
      res.json(toPreKeyBundle(deviceTemplate, otpk));
    } catch (e: unknown) {
      next(e)
    }
  }
)

// === POST: Get ALL public keys for MULTIPLE users (Without consuming OTPK) ===
router.post(
  '/public-keys',
  requireAuth,
  generalLimiter,
  zodValidate({ body: z.object({ userIds: z.array(z.string().min(1)).max(50) }) }),
  async (req, res, next) => {
    try {
      const { userIds } = req.body;

      if (!userIds || userIds.length === 0) {
        return res.json({});
      }

      const responseMap = new Map<string, Record<string, unknown>[]>();
      const missingUserIds: string[] = [];

      // 1. Try to get from Redis first
      try {
        const cacheResults = await Promise.all(
          userIds.map((uid: string) => redisClient.get(identityKey('cache:keys:public', uid)))
        );

        for (let i = 0; i < userIds.length; i++) {
          const uid = userIds[i];
          const cached = cacheResults[i];
          if (cached) {
            responseMap.set(uid, JSON.parse(cached));
          } else {
            missingUserIds.push(uid);
          }
        }
      } catch (cacheError) {
        console.error('[Cache] Redis get error in public-keys:', cacheError);
        missingUserIds.push(...userIds);
      }

      // 2. Fetch missing from DB
      if (missingUserIds.length > 0) {
        const devices = await prisma.device.findMany({
          where: { userId: { in: missingUserIds } },
          select: { id: true, userId: true, pqPublicKey: true, signingKeyV2: true }
        });

        const dbResults = new Map<string, Record<string, unknown>[]>();
        for (const uid of missingUserIds) {
          dbResults.set(uid, []);
        }

        for (const device of devices) {
          const bundle = toPublicDeviceBundle(device);

          const arr = dbResults.get(device.userId) || [];
          arr.push(bundle);
          dbResults.set(device.userId, arr);
        }

        // 3. Cache results in Redis and merge into responseMap
        try {
          await Promise.all(
            Array.from(dbResults.entries()).map(([uid, data]) => 
              redisClient.set(identityKey('cache:keys:public', uid), JSON.stringify(data), { EX: 3600 }) // Cache for 1 hour
            )
          );
        } catch (cacheError) {
          console.error('[Cache] Redis set error in public-keys:', cacheError);
        }

        for (const [uid, data] of dbResults.entries()) {
          responseMap.set(uid, data);
        }
      }

      res.json(Object.fromEntries(responseMap));
    } catch (e) {
      next(e);
    }
  }
);

// === POST: Get ALL pre-key bundles for MULTIPLE users (Bulk Fetch) ===
router.post(
  '/prekey-bundles',
  requireAuth,
  generalLimiter,
  zodValidate({ body: z.object({ userIds: z.array(z.string().min(1)).max(50) }) }),
  async (req, res, next) => {
    try {
      const { userIds } = req.body

      if (!userIds || userIds.length === 0) {
        return res.json({});
      }

      // Daily quota: validate EVERY pair up front so the request fails closed
      // before a single OTPK is consumed
      await consumeOtpkQuota((req.user as AuthJwtPayload).id, userIds)

      const responseMap = new Map<string, Record<string, unknown>[]>();
      for (const uid of userIds) {
          responseMap.set(uid, []);
      }

      // 1. Try to get cached bundles from Redis first
      const missingUserIds: string[] = [];
      try {
        const cacheResults = await Promise.all(
          userIds.map((uid: string) => redisClient.get(identityKey('cache:keys:bundle', uid)))
        );

        for (let i = 0; i < userIds.length; i++) {
          const uid = userIds[i];
          const cached = cacheResults[i];
          if (cached) {
            // Redis stores deviceTemplate (one device per user usually for PQC)
            const template = JSON.parse(cached);
            responseMap.set(uid, [template]);
          } else {
            missingUserIds.push(uid);
          }
        }
      } catch (cacheError) {
        console.error('[Cache] Redis get error in prekey-bundles:', cacheError);
        missingUserIds.push(...userIds);
      }

      // 2. Fetch missing from DB
      if (missingUserIds.length > 0) {
        const devices = await prisma.device.findMany({
          where: { userId: { in: missingUserIds } },
          include: { preKeyBundle: true },
          // Same order as `/prekey-bundle/:userId`: the newest device is the one
          // the cache must hold.
          orderBy: [{ lastActiveAt: 'desc' }, { createdAt: 'desc' }]
        });

        // The cache key holds ONE template per user (that is what the single
        // fetch reads). Writing every row left the oldest device there, so the
        // cached answer disagreed with the uncached one for the next hour.
        const cacheWrites: Array<Promise<unknown>> = [];
        for (const device of devices) {
          const template = toDeviceTemplate(device) as unknown as Record<string, unknown>;

          if (!responseMap.get(device.userId)?.length) {
            cacheWrites.push(
              redisClient.set(identityKey('cache:keys:bundle', device.userId), JSON.stringify(template), { EX: 3600 })
            );
          }

          const arr = responseMap.get(device.userId) || [];
          arr.push(template);
          responseMap.set(device.userId, arr);
        }
        await Promise.all(cacheWrites);
      }

      // 3. ATOMICALLY consume OTPKs for each device (Must ALWAYS come from DB)
      const finalResults = new Map<string, IPreKeyBundle[]>();
      for (const [uid, templates] of responseMap.entries()) {
          const userBundles: IPreKeyBundle[] = [];
          
          for (const template of templates as unknown as IDeviceTemplate[]) {
            let otpk = null;
            try {
              otpk = await claimOneTimePreKey(template.id)
            } catch (error) {
              // [AUDIT 2026-12-08] Do not swallow this: a failed consume serves a
              // bundle WITHOUT a one-time prekey, silently downgrading the X3DH
              // handshake. The request still succeeds (an OTPK is optional on the
              // client), but the failure must be visible.
              console.warn(
                '[PreKeys] OTPK consume failed; serving a bundle without a one-time prekey:',
                error instanceof Error ? error.message : String(error),
              )
            }

            userBundles.push(toPreKeyBundle(template, otpk));
          }
          finalResults.set(uid, userBundles);
      }

      res.json(Object.fromEntries(finalResults))
    } catch (e: unknown) {
      next(e)
    }
  }
)

// === GET: Get an initial session key record for a recipient ===
router.get(
  '/initial-session/:conversationId/:sessionId',
  requireAuth,
  zodValidate({ params: z.object({ conversationId: z.string(), sessionId: z.string() }) }),
  async (req, res, next) => {
    try {
      if (!req.user) throw new ApiError(401, 'Authentication required.')
      
      const authUser = req.user as AuthJwtPayload;
      const deviceId = authUser.deviceId;
      if (!deviceId) throw new ApiError(400, 'Device ID missing from session.')

      const conversationId = String(req.params.conversationId);
      const sessionId = String(req.params.sessionId);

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
        // FIX 5: convert encryptedKey to Base64
        encryptedKey: Buffer.isBuffer(keyRecord.encryptedKey) || keyRecord.encryptedKey instanceof Uint8Array ? Buffer.from(keyRecord.encryptedKey).toString('base64url') : String(keyRecord.encryptedKey),
        initiatorCiphertextsStr: Buffer.from(keyRecord.initiatorCiphertexts!).toString('base64url'),
        initiatorSigningKeyV2: Buffer.from(initiatorRecord.device.signingKeyV2).toString('base64url')
      })
    } catch (e) { next(e) }
  }
)

interface TurnResponse {
  iceServers?: Array<{ urls: string | string[]; username?: string; credential?: string }>;
}

/**
 * [docs/29 §5.7] STUN milik OPERATOR (opsional, dipisah koma di `ICE_STUN_URLS`).
 *
 * Dulu setiap jalur gagal TURN (env kosong, Cloudflare tidak mengembalikan
 * `iceServers`, atau error transient) mengembalikan STUN publik milik pihak
 * ketiga — artinya IP klien bocor ke operator luar tepat pada momen paling
 * sensitif, dan operator tidak pernah tahu TURN-nya mati. Sekarang: STUN pihak
 * ketiga TIDAK dipakai sama sekali; operator boleh mendeklarasikan STUN-nya
 * sendiri (coturn), dan kalau tidak ada, endpoint gagal **terlihat**
 * (503/502 + error code).
 */
function operatorStunServers(): string[] {
  return (process.env.ICE_STUN_URLS || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

const withOperatorStun = (stun: string[]): { iceServers: Array<{ urls: string }>; stunOnly: true } => ({
  iceServers: stun.map((urls) => ({ urls })),
  stunOnly: true,
});

router.get('/turn', requireAuth, async (req, res): Promise<unknown> => {
  const stun = operatorStunServers();
  try {
    // [docs/30 §30.9 WS-E(1)] self-hosted coturn = PRIMARY. Credentials are issued
    // by the server (HMAC, time-limited), the username uses `identityTag` — not userId —
    // so coturn logs do not map a call session to an account (docs/28).
    // Cloudflare TURN stays below as the fallback when coturn is not configured.
    const turnUrls = parseTurnUrls(process.env.TURN_URLS);
    const turnSecret = process.env.TURN_STATIC_AUTH_SECRET;
    if (isCoturnConfigured(turnSecret, turnUrls)) {
      const credential = mintTurnCredential({
        secret: turnSecret as string,
        identityTag: identityTag((req.user as AuthJwtPayload).id),
        ttlSeconds: process.env.TURN_TTL ? Number(process.env.TURN_TTL) : undefined,
      });
      const iceServers: Array<TurnIceServer | { urls: string }> = buildTurnIceServers(turnUrls, credential);
      for (const urls of stun) iceServers.push({ urls });
      return res.json({ iceServers });
    }

    const { env } = await import('../config.js');
    if (!env.cfAccountId || !env.cfTurnKeyId || !env.cfTurnApiToken) {
      if (stun.length > 0) {
        console.warn('[TURN] Cloudflare TURN tidak dikonfigurasi — memakai STUN operator (ICE_STUN_URLS) saja.');
        return res.json(withOperatorStun(stun));
      }
      console.error('[TURN] Tidak ada TURN (Cloudflare) maupun STUN operator (ICE_STUN_URLS) — menolak dengan 503, tanpa fallback ke STUN pihak ketiga.');
      return res.status(503).json({ error: 'TURN_NOT_CONFIGURED', iceServers: [] });
    }

    const url = `https://rtc.live.cloudflare.com/v1/turn/keys/${env.cfTurnKeyId}/credentials/generate-ice-servers`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${env.cfTurnApiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ttl: 86400 }),
      // [audit] Bound the call: without a timeout a slow TURN API holds the
      // request (and call setup) open for as long as it keeps the socket.
      signal: AbortSignal.timeout(5000),
    });

    if (!response.ok) {
      console.error(`[TURN] Cloudflare credentials API gagal: HTTP ${response.status}`);
      if (stun.length > 0) return res.json(withOperatorStun(stun));
      return res.status(502).json({ error: 'TURN_UNAVAILABLE', iceServers: [] });
    }

    const data = await response.json() as TurnResponse;
    if (data.iceServers && data.iceServers.length > 0) {
      return res.json({ iceServers: data.iceServers });
    }

    console.error('[TURN] Cloudflare tidak mengembalikan iceServers — menolak (tanpa fallback STUN pihak ketiga).');
    if (stun.length > 0) return res.json(withOperatorStun(stun));
    return res.status(502).json({ error: 'TURN_UNAVAILABLE', iceServers: [] });
  } catch (error) {
    console.error('[TURN] Failed to fetch credentials:', error);
    if (stun.length > 0) return res.json(withOperatorStun(stun));
    return res.status(502).json({ error: 'TURN_UNAVAILABLE', iceServers: [] });
  }
});

export default router