// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import express, { Express, Request, Response, NextFunction } from 'express'
import compression from 'compression'
import cookieParser from 'cookie-parser'
import logger from 'morgan'
import cors from 'cors'
import helmet from 'helmet'
import { rateLimit } from 'express-rate-limit'
import { doubleCsrf } from 'csrf-csrf'
import { env } from './config.js'
import { prisma } from './lib/prisma.js'
import { redisClient } from './lib/redis.js'
import { checkReadiness } from './utils/readiness.js'
import { purgeSealedUserRows } from './utils/routingIdentity.js'
import {
  deleteObjectsAndForget,
  purgeUserCloudObjects,
  type UploadLedgerDb
} from './utils/uploadsLedger.js'
import { authorizeAdminCleanup } from './utils/adminCleanupAuth.js'
import { runCleanup } from './jobs/cleanup.js'
import { revokeDeletedAccountAccess, type AccountRevokeRedis } from './utils/accountDeletion.js'
import { ADMIN_CLEANUP, incCounter } from './utils/metrics.js'
import { authCookieOptions } from './utils/sessionUtils.js'
import {
  CONVERSATION_TOKEN_HEADERS,
  isConversationTokenHttpRequest
} from './utils/conversationAuth.js'

import authRouter from './routes/auth.js'
import webauthnRouter from './routes/webauthn.js'
// Mounted before /api/auth so /api/auth/link/history/* does not hit the auth router.
import linkHistoryRouter from './routes/linkHistory.js'
import usersRouter from './routes/users.js'
import conversationsRouter from './routes/conversations.js'
// Anonymous sync/token routes: no cookie or JWT.
import groupsRouter from './routes/groups.js'
// Opaque sealed-sender mailbox: no cookie or JWT, reachable through OHTTP.
import mailboxRouter from './routes/mailbox.js'
import mailboxCredentialRouter from './routes/mailboxCredential.js'
// Token-authenticated; mounted without requireAuth because the route checks the proof.
import presenceRouter from './routes/presence.js'
import uploadsRouter from './routes/uploads.js'
import backupRouter from './routes/backup.js'
import keysRouter from './routes/keys.js'
import ktQueryRouter from './routes/ktQuery.js'
import previewsRouter from './routes/previews.js'
import pushLinksRouter from './routes/pushLinks.js'
import sessionKeysRouter from './routes/sessionKeys.js'
import burnerRouter from './routes/burner.js'
import sessionsRouter from './routes/sessions.js'
import callTokensRouter from './routes/callTokens.js'
import createOhttpRouter from './routes/ohttp.js'
import { loadOhttpConfig } from './ohttp/config.js'
import { setOhttpInternalToken } from './ohttp/clientTag.js'
import createPirRouter from './routes/pir.js'
import { loadPirConfig } from './pir/config.js'
import { requireAuth } from './middleware/auth.js'
import adminRouter from './routes/admin.js'
import storiesRoutes from './routes/stories.js'
import webpush from 'web-push'
import {
  adminCleanupLimiter,
  generalLimiter,
  mailboxIpLimiter,
  presenceLimiter
} from './middleware/rateLimiter.js'
import { clientVersionGate } from './middleware/clientVersion.js'
import { isFlagEnabled } from './utils/featureFlags.js'
import { cfAwareClientIp, clientIpTag } from './utils/clientIp.js'
import { reportRoutes } from './routes/reports.js'
import systemRouter from './routes/system.js'
import { isAllowedOrigin as isOriginAllowed } from './utils/allowedOrigin.js'
import wellKnownRouter from './routes/wellKnown.js'

if (process.env.VAPID_SUBJECT && process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT,
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  )
} else {
  console.warn('⚠️ VAPID keys not configured. Push notifications will be disabled.')
}

const app: Express = express()

// /api stays uncompressed: CSRF token plus reflected input is the BREACH class.
app.use(
  compression({
    filter: (req, res) => !req.path.startsWith('/api') && compression.filter(req, res)
  })
)

// Exactly 2 hops (nginx + Cloudflare edge); never true — a forged left-most XFF
// would bypass every IP-based rate limit.
app.set('trust proxy', 2)

const isProd = env.nodeEnv === 'production'

let wsOrigin = 'ws://127.0.0.1:4000'
if (env.appUrl) {
  try {
    const url = new URL(env.appUrl)
    wsOrigin = `${url.protocol === 'https:' ? 'wss' : 'ws'}://${url.host}`
  } catch {
    console.error('Invalid APP_URL provided for CSP:', env.appUrl)
  }
}

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        // No inline script exists, so script-src stays without unsafe-inline;
        // style-src keeps it for the loader's <style> block.
        scriptSrc: [
          "'self'",
          "'wasm-unsafe-eval'", // The WASM crypto module needs it.
          'https://challenges.cloudflare.com',
          'https://static.cloudflareinsights.com',
          'https://cloudflareinsights.com',
          isProd ? '' : "'unsafe-eval'" // The dev build needs eval.
        ].filter(Boolean),
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        imgSrc: [
          "'self'",
          'data:',
          'blob:',
          'https://cdn.jsdelivr.net',
          'https://*.cloudflarestorage.com',
          'https://nyx.example',
          'https://api.nyx.example',
          'https://storage.nyx.example',
          'https://app.nyx.example'
        ],
        mediaSrc: [
          "'self'",
          'data:',
          'blob:',
          'https://*.cloudflarestorage.com',
          'https://nyx.example',
          'https://api.nyx.example',
          'https://storage.nyx.example',
          'https://app.nyx.example'
        ],
        workerSrc: ["'self'", 'blob:'],
        connectSrc: [
          "'self'",
          wsOrigin,
          'https://api.nyx.example',
          'wss://api.nyx.example',
          'https://nyx.example',
          'https://app.nyx.example',
          'https://rt.nyx.example',
          'https://*.cloudflareinsights.com',
          'https://cloudflareinsights.com',
          'https://*.cloudflarestorage.com'
        ],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        objectSrc: ["'none'"],
        frameSrc: ["'self'", 'https://challenges.cloudflare.com'],
        frameAncestors: ["'none'"],
        ...(isProd ? { upgradeInsecureRequests: [] } : {})
      }
    },
    crossOriginResourcePolicy: { policy: 'cross-origin' }
  })
)

app.disable('x-powered-by')
// Non-standard fingerprint headers are removed here and in nginx.

// One origin allowlist, shared with the socket.io gateway.
const originPolicy = { corsOrigin: env.corsOrigin, isProd }

const corsMiddleware = cors({
  origin: (originHeader, callback) => {
    const origin = originHeader || ''
    if (isOriginAllowed(origin, originPolicy)) {
      callback(null, true)
    } else {
      console.warn(`Blocked by CORS: ${origin}`)
      // Deny with callback(null, false), not an Error (that becomes a 500).
      callback(null, false)
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'CSRF-Token',
    'x-csrf-token',
    'x-nyx-fingerprint',
    'x-nyx-installation-id',
    // Sent on every REST request; missing from the preflight blocks all API calls.
    'x-nyx-client-version',
    'if-none-match',
    'x-group-token',
    // Every header the client sends must be listed, or the preflight blocks it.
    'x-admin-token',
    'x-delete-token',
    ...Object.values(CONVERSATION_TOKEN_HEADERS)
  ],
  exposedHeaders: []
})

app.use(corsMiddleware)

if (isProd) {
  app.use(
    /^\/(?!api\/).*/, // apply to everything EXCEPT paths starting with /api/
    rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 1000, // capped to prevent resource exhaustion via a CF Tunnel bypass.
      standardHeaders: true,
      legacyHeaders: false,
      validate: { trustProxy: false },
      // HMAC tag, never the client address.
      keyGenerator: (req) => clientIpTag(req)
    })
  )
}

// Morgan only in dev: prod would log sensitive query params.
if (!isProd) {
  app.use(logger('dev'))
}
app.use(cookieParser())

app.use('/api/uploads', express.json({ limit: '1mb' }))
app.use('/api/uploads', express.urlencoded({ extended: true, limit: '1mb' }))

// The token proof signs the raw body, so keep the bytes.
app.use(
  express.json({
    limit: '1mb',
    verify: (req, _res, buf) => {
      ;(req as Request & { rawBody?: Buffer }).rawBody = buf
    }
  })
)
app.use(express.urlencoded({ extended: true, limit: '1mb' }))

app.use('/api', generalLimiter)

// Default on: minimum falls back to the app version and mutations require the header.
app.use(
  '/api',
  clientVersionGate(() => ({
    minimumVersion: process.env.MIN_CLIENT_VERSION?.trim() || env.appVersion,
    requireMutations: isFlagEnabled(process.env.CLIENT_VERSION_REQUIRE_MUTATIONS)
  }))
)

// Token-authenticated routes sit before CSRF; never mount cookie routes here.
app.use('/api/groups', groupsRouter)
app.use('/api/mailbox', mailboxIpLimiter)
app.use('/api/mailbox', mailboxRouter)
app.use('/api/mailbox', mailboxCredentialRouter)

app.use((req, res, next) => {
  res.setTimeout(30000, () => {
    res.status(408).send({ error: 'Request Timeout' })
  })
  next()
})

// Destructive operator endpoint: separate secret, optional IP allowlist, 5/hour.
// Runs the same cleanup pass as the cron and reports per-step counts.
app.post('/api/admin/cleanup', adminCleanupLimiter, async (req, res) => {
  const decision = authorizeAdminCleanup(
    { providedKey: req.headers['x-admin-key'], clientIp: cfAwareClientIp(req) },
    {
      cleanupSecret: process.env.ADMIN_CLEANUP_SECRET,
      chatSecret: process.env.CHAT_SECRET,
      ipAllowlist: process.env.ADMIN_CLEANUP_IP_ALLOWLIST
    }
  )

  if (!decision.ok) {
    const result = decision.reason === 'secret-not-configured' ? 'error' : 'forbidden'
    incCounter(ADMIN_CLEANUP, { result })
    console.warn(`[Admin] cleanup rejected (${decision.reason})`)
    return res.status(403).json({ error: 'Forbidden' })
  }

  try {
    const ledgerDb = prisma as unknown as UploadLedgerDb
    const report = await runCleanup(prisma, {
      purgeObjects: (userId) => purgeUserCloudObjects(ledgerDb, userId),
      deleteObjects: (keys) => deleteObjectsAndForget(ledgerDb, keys),
      purgeUser: (userId) => purgeSealedUserRows(prisma, userId),
      revokeAccess: (userId) =>
        revokeDeletedAccountAccess(redisClient as unknown as AccountRevokeRedis, prisma, userId),
      deletedAccountRetentionDays: env.deletedAccountRetentionDays,
      log: (message) => console.log(message)
    })
    // Partial failure answers 500, not a success banner over half-finished work.
    const status = report.errors.length > 0 ? 500 : 200
    incCounter(ADMIN_CLEANUP, { result: report.errors.length > 0 ? 'partial' : 'ok' })
    console.log(
      `[Admin] manual cleanup finished (secret ${decision.dedicatedSecret ? 'dedicated' : 'CHAT_SECRET'}): ` +
        `refreshTokens=${report.refreshTokens} sessionKeys=${report.sessionKeys} accounts=${report.accounts} ` +
        `stories=${report.stories} ` +
        `memberships=${report.memberships} errors=${report.errors.length}`
    )
    res.status(status).json({
      message:
        report.errors.length > 0 ? 'Cleanup finished with partial failures' : 'Cleanup finished',
      counts: {
        refreshTokens: report.refreshTokens,
        sessionKeys: report.sessionKeys,
        accounts: report.accounts,
        stories: report.stories,
        pushSubscriptions: report.pushSubscriptions,
        memberships: report.memberships
      },
      errors: report.errors
    })
  } catch (error) {
    incCounter(ADMIN_CLEANUP, { result: 'error' })
    console.error('[Admin] Cleanup failed:', error)
    res.status(500).json({ error: 'Cleanup failed' })
  }
})

const { doubleCsrfProtection, generateCsrfToken } = doubleCsrf({
  getSecret: () => env.csrfSecret,
  // Per-client state, or parallel tabs overwrite each other's CSRF token.
  getSessionIdentifier: (req) => {
    const iid = req.headers['x-nyx-installation-id']
    if (typeof iid === 'string' && iid.length > 0) return `iid:${iid}`
    // The Cloudflare edge overwrites CF-Connecting-IP, so it cannot be forged.
    return `ip:${cfAwareClientIp(req)}`
  },
  cookieName: 'x-csrf-token',
  // Same attributes as the session cookie: WebKit drops a Secure cookie on http.
  cookieOptions: authCookieOptions(),
  size: 64,
  ignoredMethods: ['GET', 'HEAD', 'OPTIONS'],
  getCsrfTokenFromRequest: (req) => String(req.headers['csrf-token'] ?? ''),
  // Bearer requests carry no cookie, so CSRF does not apply.
  skipCsrfProtection: (req) =>
    isConversationTokenHttpRequest({
      headers: req.headers as Record<string, unknown>,
      method: req.method,
      path: req.path
    })
})

// The OHTTP envelope is opaque, so this mounts before CSRF and only when enabled.
const ohttpConfig = loadOhttpConfig()
// The relay token proves a client tag really came from the relay.
setOhttpInternalToken(ohttpConfig?.internalToken)
const pirConfig = loadPirConfig()
if (ohttpConfig) {
  app.use(
    '/api/ohttp',
    createOhttpRouter(ohttpConfig, {
      relayGuards: ohttpConfig.tokenMode === 'off' ? [requireAuth, doubleCsrfProtection] : [],
      // With a separate relay process, /relay is not mounted here.
      exposeRelay: process.env.OHTTP_RELAY_EXTERNAL !== '1'
    })
  )
}

const SESSION_COOKIES = ['at', 'rt'] as const

function hasSessionCookie(req: Request): boolean {
  return SESSION_COOKIES.some((name) => Boolean(req.cookies?.[name]))
}

app.use((req, res, next) => {
  // Skipped only when no session cookie exists; a cookie request still needs CSRF.
  if (
    (/^\/api\/pir\/[a-z0-9_-]+\/(manifest|query)$/.test(req.path) ||
      req.path === '/api/keys/kt/search') &&
    !hasSessionCookie(req)
  ) {
    return next()
  }
  doubleCsrfProtection(req, res, next)
})

// Mounted before the keys router so /api/keys/kt/* does not hit /:something.
app.use('/api/keys/kt', ktQueryRouter)

// Below CSRF: above it, pre-key mutations could be CSRFed cross-site.
app.use('/api/keys', keysRouter)
app.use('/api/call-tokens', callTokensRouter)
if (pirConfig) {
  app.use('/api/pir', createPirRouter(pirConfig))
}

app.get('/api/csrf-token', (req: Request, res: Response) => {
  const csrfToken = generateCsrfToken(req, res)
  res.json({ csrfToken })
})

app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
  res.set('Pragma', 'no-cache')
  res.set('Expires', '0')
  res.set('Surrogate-Control', 'no-store')
  next()
})

// Kill switch: unmounted answers 404, so the client treats the feature as unavailable.
if (env.linkHistoryEnabled) {
  app.use('/api/auth/link/history', linkHistoryRouter)
}
app.use('/api/auth', authRouter)
app.use('/api/auth', webauthnRouter)
app.use('/api/users', usersRouter)
app.use('/api/conversations', conversationsRouter)
app.use('/api/presence', presenceLimiter, presenceRouter)
app.use('/api/uploads', uploadsRouter)
app.use('/api/backup', backupRouter)
app.use('/api/previews', previewsRouter)
app.use('/api/push', pushLinksRouter)
app.use('/api/session-keys', sessionKeysRouter)
// Destroy gate that does not depend on a socket.
app.use('/api/burner', burnerRouter)
app.use('/api/reports', reportRoutes)
app.use('/api/admin', adminRouter)
app.use('/api/sessions', sessionsRouter)
app.use('/api/stories', storiesRoutes)
app.use('/api/system', systemRouter)
app.use('/.well-known', wellKnownRouter)

app.get('/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok' })
})

app.get('/health/live', (_req: Request, res: Response) => {
  res.set('Cache-Control', 'no-store')
  res.json({ status: 'live' })
})

// External monitors use this; detail stays in the server log, the body is minimal.
app.get('/health/ready', async (_req: Request, res: Response) => {
  res.set('Cache-Control', 'no-store')
  const { ok, failed } = await checkReadiness([
    {
      name: 'redis',
      run: async () => {
        if (!redisClient.isReady) throw new Error('redis not ready')
        await redisClient.ping()
      }
    },
    { name: 'postgres', run: () => prisma.$queryRaw`SELECT 1` }
  ])
  if (!ok) {
    console.warn('[health] not ready:', failed.join(','))
    return res.status(503).json({ status: 'unready' })
  }
  res.json({ status: 'ready' })
})

app.use(
  (
    err: Error & { type?: string; status?: number; code?: string },
    _req: Request,
    res: Response,
    _next: NextFunction
  ) => {
    if (err.code === 'EBADCSRFTOKEN') {
      return res.status(403).json({ error: 'Invalid CSRF token' })
    }
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Invalid JSON' })
    }
    if (err?.status && err?.message) {
      return res.status(err.status).json({ error: err.message })
    }

    console.error('❌ Server Error:', err)
    res.status(500).json({ error: 'Internal server error' })
  }
)

export default app
