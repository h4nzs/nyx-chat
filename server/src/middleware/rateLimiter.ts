import rateLimit from 'express-rate-limit'
import { RedisStore } from 'rate-limit-redis'
import { redisClient } from '../lib/redis.js'
import { Request, Response, NextFunction } from 'express';
import { clientRateLimitTag } from '../utils/clientIp.js'
import { searchRateKey } from '../utils/searchRateKey.js'
import { ADMIN_CLEANUP, incCounter } from '../utils/metrics.js'

// Secure client key: CF-Connecting-IP first (through the Cloudflare edge it is
// always overwritten by CF, so it cannot be forged), then req.ip as a fallback.
//
// [docs/30 §30.12 WS-H] The key is NOT the address: it is the **peppered HMAC
// tag** of the address (`clientIpTag`). `RedisStore` writes `rl:<prefix>:<key>`
// to Redis, so a raw IP here would put a list of client addresses in a Redis
// snapshot (which violates the audit rule "no IP in DB/Redis").
// [audit N8-02] OHTTP traffic arrives over loopback, so its IP is the same for
// every client; `clientRateLimitTag` uses the OHTTP token subject (per account)
// for that path and the IP tag for ordinary traffic. Without this, one client
// verifying many contacts would drain a bucket shared by 300 requests / 15 min.
const secureKeyGenerator = (req: Request): string => clientRateLimitTag(req);

// Skip only on an explicit opt-out (`SKIP_RATE_LIMIT=1`, dev and E2E) and for
// CORS preflight. Never key this on `NODE_ENV`: `.env.example` and
// docker-compose ship `NODE_ENV=development`, so a deploy that copies them
// would silently allow unlimited password guessing.
const skipRules = (req: Request) => {
  return process.env.SKIP_RATE_LIMIT === '1' || req.method === 'OPTIONS';
};

// Presence and payload acks have their own buckets: presence long-polls every
// few seconds and an ack flushes after each burst of messages, so both would
// otherwise drain the shared API budget and make send and history return 429
// (docs/44 review 2026-12-11). Acks stay capped by the per-token 120/min bucket
// in `routes/messages.ts`; this only keeps them out of the general one.
const ACK_PATH = /^\/messages\/[^/]+\/ack\/?$/;
const skipGeneralRules = (req: Request) => skipRules(req) || req.path.startsWith('/presence') || ACK_PATH.test(req.path);

/**
 * Shared shape of every Redis-backed limiter.
 *
 * One factory instead of nine near-copies: a change to an option (the store,
 * the headers, `passOnStoreError`) must reach every bucket, or one route ends up
 * with different behaviour than its neighbours.
 */
interface RedisLimiterOptions {
  prefix: string
  windowMs: number
  max: number
  skip: (req: Request) => boolean
  /** Per-account key for enumeration endpoints; defaults to the client tag. */
  keyGenerator?: (req: Request) => string
  message?: { error: string }
  handler?: (req: Request, res: Response, next: NextFunction) => void
}

/**
 * Build one Redis-backed limiter.
 *
 * [audit] `passOnStoreError: true` is deliberate: when Redis is unavailable the
 * store throws instead of answering, and `express-rate-limit` would then pass
 * that error to the Express error handler — every `/api` request would answer
 * 500 for as long as Redis is down. A rate limit is anti-abuse, not a security
 * gate, so the request is allowed and the failure is logged (same fail-open
 * rule as the realtime path in `utils/redisResilience.ts`).
 */
function redisLimiter(options: RedisLimiterOptions): ReturnType<typeof rateLimit> {
  return rateLimit({
    windowMs: options.windowMs,
    max: options.max,
    standardHeaders: true,
    legacyHeaders: false,
    skip: options.skip,
    keyGenerator: options.keyGenerator ?? secureKeyGenerator,
    validate: { trustProxy: false },
    passOnStoreError: true,
    ...(options.message ? { message: options.message } : {}),
    ...(options.handler ? { handler: options.handler } : {}),
    store: new RedisStore({
      prefix: options.prefix,
      sendCommand: (...args: string[]) => redisClient.sendCommand(args),
    }),
  });
}

// 1. General limiter: every ordinary API route.
// Limit: 300 requests per 15 minutes per client tag (production default).
//
// [nightly 42362200951] The k6 load test runs 100 VUs from ONE runner IP, so the
// 300/15 min bucket is empty after ~1 minute and 92% of requests answered 429 —
// the gate then measured the limiter, not the relay. `GENERAL_RATE_LIMIT_MAX` is
// raised only in the ephemeral nightly stack (not the default, not disabled),
// because real load comes from many client IPs, not one host.
const generalMax = Number(process.env.GENERAL_RATE_LIMIT_MAX || 300);

/** General limit per client tag; the env value must be positive (a typo must not disable the limiter). */
export const generalLimiter = redisLimiter({
  prefix: 'rl:general:',
  windowMs: 15 * 60 * 1000,
  max: Number.isFinite(generalMax) && generalMax > 0 ? generalMax : 300,
  skip: skipGeneralRules,
  message: {
    error: 'Too many requests, please try again later.'
  },
});

// 1b. Presence limiter: a long poll is a held connection, not a bursty read.
//
// Each open conversation sends one request per 4 s (~15/min); 2400 per 15 min
// per client tag leaves room for a NAT with several concurrent chats while
// still bounding connection pressure. The per-membership bucket in
// `routes/presence.ts` is the tighter cap; this one protects the process.
const presenceMax = Number(process.env.PRESENCE_RATE_LIMIT_MAX || 2400);

export const presenceLimiter = redisLimiter({
  prefix: 'rl:presence:',
  windowMs: 15 * 60 * 1000,
  max: Number.isFinite(presenceMax) && presenceMax > 0 ? presenceMax : 2400,
  skip: skipRules,
  message: { error: 'PRESENCE_RATE_LIMIT: Too many presence requests. Please wait.' },
});

// 2. Auth limiter: deliberately strict for login / register / restore.
// Limit: 20 requests per hour per client tag.
export const authLimiter = redisLimiter({
  prefix: 'rl:auth:',
  windowMs: 60 * 60 * 1000,
  max: 20,
  skip: skipRules,
  message: {
    error: 'Too many login attempts. Please try again after an hour.'
  },
});

// 3. Upload limiter: stops upload spam.
// Limit: 20 uploads per hour.
export const uploadLimiter = redisLimiter({
  prefix: 'rl:upload:',
  windowMs: 60 * 60 * 1000,
  max: 20,
  skip: skipRules,
  message: {
    error: 'Upload limit reached. Please wait a while.'
  },
});

// 4. [AUDIT 2026-10-24] GUEST identity creation (`POST /api/auth/burner`).
//
// Without a dedicated limiter, one IP could mint hundreds of guests (the general
// limiter allows 300/15 min) and every guest has its own chat bucket — so no
// per-user limit bounds anyone. 30/hour is enough for a human opening a few
// burner links and closes mass identity creation.
export const burnerLimiter = redisLimiter({
  prefix: 'rl:burner:',
  windowMs: 60 * 60 * 1000,
  max: 30,
  skip: skipRules,
  message: {
    error: 'Too many burner sessions from this network. Try again later.'
  },
});

/**
 * [docs/35 Phase 4] Search limit PER ACCOUNT: 30/minute.
 *
 * The general limiter counts per client tag, so one account behind a NAT/CGNAT
 * can hoard a shared budget, while many accounts on one IP (office, VPN) block
 * each other. Search is an enumeration endpoint, so the limit must stick to the
 * account. Key = HMAC tag (`utils/searchRateKey.ts`).
 */
export const searchLimiter = redisLimiter({
  prefix: 'rl:search:',
  windowMs: 60 * 1000,
  max: 30,
  skip: skipRules,
  keyGenerator: searchRateKey,
  message: { error: 'SEARCH_RATE_LIMITED: Too many searches. Please wait a minute.' },
});

/**
 * [docs/42 WP5] PIR query limit PER ACCOUNT: 120/minute.
 *
 * One PIR search = 3 slots × 2 servers = **6** query requests, so the 30/min
 * `searchLimiter` would only allow 5 searches/minute. This limiter counts 20
 * searches/minute at the same load.
 *
 * Deliberately does NOT use `searchIpLimiter`: all PIR traffic goes through the
 * OHTTP gateway, so every client looks like one IP and a per-IP limit would
 * block everyone at once.
 */
export const pirQueryLimiter = redisLimiter({
  prefix: 'rl:pir-query:',
  windowMs: 60 * 1000,
  max: 120,
  skip: skipRules,
  keyGenerator: searchRateKey,
  message: { error: 'SEARCH_RATE_LIMITED: Too many private searches. Please wait a minute.' },
});

/**
 * Limit per client tag: 90/minute. Not a replacement for the account limit, but
 * a brake on creating many accounts to dodge it from one host.
 */
export const searchIpLimiter = redisLimiter({
  prefix: 'rl:search-ip:',
  windowMs: 60 * 1000,
  max: 90,
  skip: skipRules,
  message: { error: 'SEARCH_RATE_LIMITED: Too many searches from this network.' },
});

/**
 * [audit N7-01] KT proof limit: 240/minute per client tag.
 *
 * `POST /api/keys/kt/search` is deliberately **account-less** (KT proofs are
 * public data; what must stay hidden is "which account is interested in whose
 * hash"). It therefore cannot share `generalLimiter`: a client verifying
 * hundreds of contacts would drain the group-sync and PIR budget. A separate
 * store with a wider limit keeps a proof burst from dragging the other routes;
 * the OHTTP relay still caps each client at 120/minute.
 */
export const ktProofLimiter = redisLimiter({
  prefix: 'rl:ktproof:',
  windowMs: 60 * 1000,
  max: 240,
  skip: skipRules,
  message: { error: 'KT_PROOF_RATE_LIMITED: Too many proof requests. Please wait a minute.' },
});

// 5. [R6 2026-10-15] Admin cleanup limiter.
//
// `POST /api/admin/cleanup` really deletes rows (including dormant accounts), so
// guessing `x-admin-key` must be slow: 5 attempts per hour per client tag.
//
// Deliberately WITHOUT `RedisStore`, unlike the limiters above: if Redis is
// down, `rate-limit-redis` throws and the ops endpoint would answer 500 exactly
// when it is most needed. NYX runs a single instance (`docs/10`), so an
// in-memory count already meets the goal here (slowing a brute force of the
// key) without adding a dependency that can switch it off.
export const adminCleanupLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipRules,
  keyGenerator: secureKeyGenerator,
  validate: { trustProxy: false },
  handler: (req: Request, res: Response, _next: NextFunction) => {
    // Counted so a brute-force attempt shows on the dashboard, not only in the
    // response to the attacking client.
    incCounter(ADMIN_CLEANUP, { result: 'rate_limited' })
    res.status(429).json({ error: 'Too many cleanup attempts. Try again later.' })
  }
})
