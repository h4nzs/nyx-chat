// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
import express, { Express, Request, Response, NextFunction } from "express";
import compression from "compression";
import cookieParser from "cookie-parser";
import logger from "morgan";
import cors from "cors";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { doubleCsrf } from "csrf-csrf";
import { env } from "./config.js";
import { prisma } from "./lib/prisma.js";
import { redisClient } from "./lib/redis.js";
import { checkReadiness } from "./utils/readiness.js";
import { purgeSealedUserRows } from "./utils/routingIdentity.js";
// [AUDIT media purge] Manual cleanup uses the same R2 object path as the cron.
import { deleteObjectsAndForget, purgeUserCloudObjects, type UploadLedgerDb } from "./utils/uploadsLedger.js";
import { authorizeAdminCleanup } from "./utils/adminCleanupAuth.js";
import { runCleanup } from "./jobs/cleanup.js";
import { ADMIN_CLEANUP, incCounter } from "./utils/metrics.js";
import { authCookieOptions } from "./utils/sessionUtils.js";
import { CONVERSATION_TOKEN_HEADERS, isConversationTokenHttpRequest } from "./utils/conversationAuth.js";

import authRouter from "./routes/auth.js";
import webauthnRouter from "./routes/webauthn.js";
// [docs/40] Device link-history archive — mounted BEFORE `/api/auth` so
// `/api/auth/link/history/*` does not fall into the generic auth router.
import linkHistoryRouter from "./routes/linkHistory.js";
import usersRouter from "./routes/users.js";
import conversationsRouter from "./routes/conversations.js";
// [docs/37 §37.3.3] Anonymous group sync/token — deliberately WITHOUT a cookie/JWT.
import groupsRouter from "./routes/groups.js";
import messagesRouter from "./routes/messages.js";
// [docs/44 H follow-up] Presence/typing use a conversation token, not the
// account socket. Mounted without `requireAuth`; the route verifies token proof.
import presenceRouter from "./routes/presence.js";
import uploadsRouter from "./routes/uploads.js";
import backupRouter from "./routes/backup.js";
import keysRouter from "./routes/keys.js";
import ktQueryRouter from "./routes/ktQuery.js";
import previewsRouter from "./routes/previews.js";
// [docs/43 T3] exchange an opaque notification token for a conversation id.
import pushLinksRouter from "./routes/pushLinks.js";
import sessionKeysRouter from "./routes/sessionKeys.js";
import burnerRouter from "./routes/burner.js";
import sessionsRouter from "./routes/sessions.js";
// [docs/30 §30.9 WS-E(2)] Call relay address issuer (a token, not a userId).
import callTokensRouter from "./routes/callTokens.js";
// [docs/35 Phase 3] OHTTP — the router is mounted only when OHTTP_ENABLED=1.
import createOhttpRouter from "./routes/ohttp.js";
import { loadOhttpConfig } from "./ohttp/config.js";
import { setOhttpInternalToken } from "./ohttp/clientTag.js";
// [docs/42 WP5] Two-server PIR — proxy to the A/B sidecar roles, only when PIR_ENABLED=1.
import createPirRouter from "./routes/pir.js";
import { loadPirConfig } from "./pir/config.js";
import { requireAuth } from "./middleware/auth.js";
import adminRouter from "./routes/admin.js";
import storiesRoutes from "./routes/stories.js";
import subscriptionsRouter from "./routes/subscriptions.js";
import webpush from "web-push";
import { adminCleanupLimiter, generalLimiter, presenceLimiter } from "./middleware/rateLimiter.js";
import { clientVersionGate } from "./middleware/clientVersion.js";
import { cfAwareClientIp, clientIpTag } from "./utils/clientIp.js";
import { reportRoutes } from "./routes/reports.js";
import systemRouter from "./routes/system.js";
// [AUDIT 2026-10-24] Allowlist origin bersama REST ↔ gateway socket.io.
import { isAllowedOrigin as isOriginAllowed } from "./utils/allowedOrigin.js";
import wellKnownRouter from "./routes/wellKnown.js";

// Set VAPID keys for web-push notifications
if (process.env.VAPID_SUBJECT && process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT,
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
} else {
  console.warn("⚠️ VAPID keys not configured. Push notifications will be disabled.");
}

const app: Express = express();

// [docs/43 T6] Do not compress /api: a CSRF token in JSON plus reflected input is
// the BREACH class. Ciphertext is high-entropy anyway, so compression saves
// nothing meaningful; static assets are still compressed.
app.use(compression({
  filter: (req, res) => !req.path.startsWith('/api') && compression.filter(req, res),
}));

// Trust Proxy: exactly 2 hops — nginx (socket) + the Cloudflare edge.
// NEVER `true`: XFF is appended at every hop, so the left-most entry can be
// forged by a client to bypass every IP-based rate limit (finding H1).
// With an exact hop count, Express ignores a forged left-most XFF entry.
app.set('trust proxy', 2);

// === SECURITY / CORS ===
const isProd = env.nodeEnv === 'production';

// Derive the WebSocket origin dynamically
let wsOrigin = 'ws://127.0.0.1:4000';
if (env.appUrl) {
  try {
    const url = new URL(env.appUrl);
    wsOrigin = `${url.protocol === 'https:' ? 'wss' : 'ws'}://${url.host}`;
  } catch {
    console.error("Invalid APP_URL provided for CSP:", env.appUrl);
  }
}

// Use Helmet for the baseline security headers
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      // [AUDIT F-10 residual, closed] unsafe-inline is REMOVED from script-src.
      // index.html has no inline <script> at all (the only scripts are external
      // modules `/assets/…` / `/src/main.tsx`), and PWA registerSW uses an
      // external `registerSW.js` (`injectRegister: 'script-defer'`).
      // style-src still allows unsafe-inline for the loader's <style> block.
      scriptSrc: [
        "'self'",
        "'wasm-unsafe-eval'", // Required by the WASM crypto module
        // [AUDIT F-10] The Cloudflare wildcard is gone: the hosts actually used
        // (Turnstile + Web Analytics) are listed explicitly.
        "https://challenges.cloudflare.com",
        "https://static.cloudflareinsights.com",
        "https://cloudflareinsights.com",
        isProd ? "" : "'unsafe-eval'" // dev mode sometimes needs eval
      ].filter(Boolean),
      styleSrc: [
        "'self'",
        "'unsafe-inline'",
        "https://fonts.googleapis.com"
      ],
      imgSrc: [
        "'self'",
        "data:",
        "blob:",
        "https://cdn.jsdelivr.net",
        "https://*.cloudflarestorage.com",
        "https://nyx-app.my.id",
	"https://api.nyx-app.my.id",
	"https://storage.nyx-app.my.id",
        "https://app.nyx-app.my.id"
      ],
      mediaSrc: [
        "'self'",
        "data:",
        "blob:",
        "https://*.cloudflarestorage.com",
        "https://nyx-app.my.id",
        "https://api.nyx-app.my.id",
        "https://storage.nyx-app.my.id",
        "https://app.nyx-app.my.id"
      ],
      workerSrc: [
        "'self'",
        "blob:"
      ],
      connectSrc: [
        "'self'",
        wsOrigin,
        "https://api.nyx-app.my.id",
        "wss://api.nyx-app.my.id",
        "https://nyx-app.my.id",
	"https://app.nyx-app.my.id",
	"https://rt.nyx-app.my.id",
        "https://*.cloudflareinsights.com",
        "https://cloudflareinsights.com",
        "https://*.cloudflarestorage.com"
      ],
      fontSrc: [
        "'self'",
        "https://fonts.gstatic.com"
      ],
      objectSrc: ["'none'"],
      frameSrc: ["'self'", "https://challenges.cloudflare.com"],
      frameAncestors: ["'none'"],
      // Disable upgradeInsecureRequests on local/http so HTTPS is not forced
      ...(isProd ? { upgradeInsecureRequests: [] } : {}),
    },
  },
  // Allow resources to load cross-origin (e.g. avatar images)
  crossOriginResourcePolicy: { policy: "cross-origin" },
}));

app.disable('x-powered-by');
// [docs/43 T4] Non-standard fingerprint headers (X-Edge-Relay/X-Sec-Protocol/
// X-Powered-By) are removed from Express AND nginx: they add nothing for the
// client, but name the internal stack and make fingerprinting easier.

// [AUDIT 2026-10-24] The origin allowlist lives in ONE place
// (`utils/allowedOrigin.ts`). It used to be copied verbatim into the socket.io
// gateway; adding an origin on one side made the other transport block without a
// clear error (the `x-group-token` case is in this file's history).
const originPolicy = { corsOrigin: env.corsOrigin, isProd };

const corsMiddleware = cors({
  origin: (originHeader, callback) => {
    const origin = originHeader || '';
    if (isOriginAllowed(origin, originPolicy)) {
      callback(null, true);
    } else {
      console.warn(`Blocked by CORS: ${origin}`);
      // Deny WITHOUT throwing: an Error here would fall through to the generic
      // error handler (500). callback(null, false) omits ACAO headers so the
      // browser blocks the response instead.
      callback(null, false);
    }
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "Content-Type", 
    "Authorization", 
    "CSRF-Token", 
    "x-csrf-token",
    "x-nyx-fingerprint",
    "x-nyx-installation-id",
    // [SELF-HOST FIX 2026-10-15] The web client sends this build-version header
    // on EVERY REST request (`web/src/lib/clientVersion.ts`, consumed by
    // `middleware/clientVersion.ts`). Because app and API are different origins
    // (app.nyx-app.my.id → api.nyx-app.my.id), the OPTIONS preflight checks this
    // list: without the whitelist the browser blocks EVERY API call with
    // "Request header field x-nyx-client-version is not allowed by
    // Access-Control-Allow-Headers" — the page goes blank with no clear message.
    "x-nyx-client-version",
    "if-none-match",
    "x-group-token",
    // [BUGFIX CORS 2026-10-02] Capability/blind-auth headers MUST be whitelisted
    // — without this the OPTIONS preflight fails and the browser blocks EVERY
    // request carrying them (as seen in the logs: add-participant → key-rotation
    // and PUT details NetworkError → new-era metadata never reached the server →
    // the new member could not decrypt metadata or send).
    "x-admin-token",
    // [audit F-14/04 · drift #18] `x-delivery-tokens` is gone from the protocol
    // (hard cut of per-member group tokens); keeping it would only widen the
    // preflight surface with no client sending it.
    "x-delete-token",
    // [docs/44 §44.16.2] Conversation-token auth. All four are read by
    // `utils/conversationAuth.ts`; without the preflight allowlist the browser
    // blocks send/fetch/receipts on a different API origin.
    ...Object.values(CONVERSATION_TOKEN_HEADERS),
  ],
  // No non-simple response header needs to be read by the client: the PIR
  // manifest is `no-store` now (docs/42 WP5), so no ETag is exposed any more.
  exposedHeaders: [],
});

app.use(corsMiddleware);

// Global rate limiter for non-API routes (e.g. static assets, health checks if not under /api)
// This prevents conflict with the Redis-backed generalLimiter used for /api
if (isProd) {
  app.use(
    /^\/(?!api\/).*/, // apply to everything EXCEPT paths starting with /api/
    rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 1000, // capped to prevent resource exhaustion via a CF Tunnel bypass.
      standardHeaders: true,
      legacyHeaders: false,
      validate: { trustProxy: false },
      // Spoof-resistant keying like the /api limiter (CF-Connecting-IP first),
      // and an HMAC **tag** in both cases — never the client address
      // (docs/30 §30.12 WS-H).
      keyGenerator: (req) => clientIpTag(req)
    })
  );
}

// === MIDDLEWARE ===
// Morgan only in development — in prod `dev` logs the full URL including
// sensitive query params (e.g. the identifier in a recover challenge).
if (!isProd) {
  app.use(logger("dev"));
}
app.use(cookieParser());

// Body parser split: uploads need a large limit, everything else a small one
app.use("/api/uploads", express.json({ limit: "1mb" }));
app.use("/api/uploads", express.urlencoded({ extended: true, limit: "1mb" }));

// [docs/44 §44.16.2] The conversation-token proof signs the request body, so the
// raw bytes must survive parsing. Keep the buffer for the duration of the request.
app.use(express.json({
  limit: "1mb",
  verify: (req, _res, buf) => {
    (req as Request & { rawBody?: Buffer }).rawBody = buf
  },
}));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));

// === SECURITY & STABILITY ===
app.use("/api", generalLimiter);

// [R2 2026-10-15] Client version gate. Mounted BEFORE CSRF and before any
// router: a client that is too old is refused early (HTTP 426 +
// `CLIENT_TOO_OLD`), so it gets a clear "update" message instead of half-working
// behaviour (e.g. losing group keys without an error). The gate is off when
// `MIN_CLIENT_VERSION` is unset, and a client that sends no version header still
// passes — see `utils/clientVersion.ts` for the full reasoning.
// [D1 2026-10-27] `CLIENT_VERSION_REQUIRE_MUTATIONS=1` rejects mutations without a
// version header (reads still pass). Off by default: behaviour does not change
// until an operator opts in at cutover.
app.use("/api", clientVersionGate(() => ({
  minimumVersion: process.env.MIN_CLIENT_VERSION,
  requireMutations: process.env.CLIENT_VERSION_REQUIRE_MUTATIONS === '1',
})));

// [docs/37 §37.3.3] The token-first group router is mounted BEFORE the CSRF
// layer: every endpoint is authenticated by token possession in the body
// (sync/refresh/membership) or an admin capability header, so no session cookie
// can be used for CSRF. Do not put cookie-bearing routes under this prefix.
app.use("/api/groups", groupsRouter);

app.use((req, res, next) => {
  res.setTimeout(30000, () => {
    res.status(408).send({ error: "Request Timeout" });
  });
  next();
});

/**
 * Manual maintenance for operators (docs/10 §10.13): run the **same cleanup
 * pass** as the `systemSweeper` cron without waiting for 00:00.
 *
 * This endpoint used to validate the key and answer "Cleanup triggered" without
 * doing anything — a success answer for work that never happened. It now calls
 * `runCleanup` (one implementation shared with the cron) and returns per-row-type
 * counts plus per-step failures, so an operator can prove the work happened from
 * the response instead of assuming it.
 *
 * Authorization: `x-admin-key` (timing-safe compare, fail-closed when the server
 * secret is empty). [R6 2026-10-15] The policy moved to the pure
 * `utils/adminCleanupAuth.ts` so it can be tested, and was hardened because this
 * endpoint is destructive: a SEPARATE secret (`ADMIN_CLEANUP_SECRET`, falling
 * back to `CHAT_SECRET` for compatibility), an OPTIONAL IP allowlist
 * (`ADMIN_CLEANUP_IP_ALLOWLIST`), a dedicated rate limit
 * (`adminCleanupLimiter`, 5/hour), plus metrics and an audit log. It stays before
 * the CSRF middleware so cron/ops can call it with a key, not a browser session.
 */
app.post("/api/admin/cleanup", adminCleanupLimiter, async (req, res) => {
  const decision = authorizeAdminCleanup(
    { providedKey: req.headers["x-admin-key"], clientIp: cfAwareClientIp(req) },
    {
      cleanupSecret: process.env.ADMIN_CLEANUP_SECRET,
      chatSecret: process.env.CHAT_SECRET,
      ipAllowlist: process.env.ADMIN_CLEANUP_IP_ALLOWLIST,
    }
  );

  if (!decision.ok) {
    // Two different classes so an operator can tell "wrong key" from
    // "configuration incomplete" — without logging an IP or key value to metrics.
    const result = decision.reason === 'secret-not-configured' ? 'error' : 'forbidden';
    incCounter(ADMIN_CLEANUP, { result });
    console.warn(`[Admin] cleanup rejected (${decision.reason})`);
    return res.status(403).json({ error: "Forbidden" });
  }

  try {
    const ledgerDb = prisma as unknown as UploadLedgerDb;
    const report = await runCleanup(prisma, {
      purgeObjects: (userId) => purgeUserCloudObjects(ledgerDb, userId),
      deleteObjects: (keys) => deleteObjectsAndForget(ledgerDb, keys),
      purgeUser: (userId) => purgeSealedUserRows(prisma, userId),
      log: (message) => console.log(message),
    });
    // Partial failure answers non-2xx: the operator must see that a step is not
    // clean, not a "success" banner over half-finished work.
    const status = report.errors.length > 0 ? 500 : 200;
    incCounter(ADMIN_CLEANUP, { result: report.errors.length > 0 ? 'partial' : 'ok' });
    console.log(
      `[Admin] manual cleanup finished (secret ${decision.dedicatedSecret ? 'dedicated' : 'CHAT_SECRET'}): ` +
      `refreshTokens=${report.refreshTokens} sessionKeys=${report.sessionKeys} accounts=${report.accounts} ` +
      `subscriptions=${report.subscriptions} stories=${report.stories} ` +
      `memberships=${report.memberships} errors=${report.errors.length}`
    );
    res.status(status).json({
      message: report.errors.length > 0 ? "Cleanup finished with partial failures" : "Cleanup finished",
      counts: {
        refreshTokens: report.refreshTokens,
        sessionKeys: report.sessionKeys,
        accounts: report.accounts,
        subscriptions: report.subscriptions,
        stories: report.stories,
        pushSubscriptions: report.pushSubscriptions,
        memberships: report.memberships,
      },
      errors: report.errors,
    });
  } catch (error) {
    incCounter(ADMIN_CLEANUP, { result: 'error' });
    console.error("[Admin] Cleanup failed:", error);
    res.status(500).json({ error: "Cleanup failed" });
  }
});

// === CSRF Protection ===
const { doubleCsrfProtection, generateCsrfToken } = doubleCsrf({
  getSecret: () => env.csrfSecret,
  // FIX: per-CLIENT identifier (not a global "api") — every client used to
  // share one CSRF state, so two tabs/clients could overwrite each other's token
  // (random 403s when multi-tab or parallel).
  getSessionIdentifier: (req) => {
    const iid = req.headers['x-nyx-installation-id'];
    if (typeof iid === 'string' && iid.length > 0) return `iid:${iid}`;
    // cfAwareClientIp: XFF can be forged on a tunnel path straight to Express;
    // the Cloudflare edge overwrites CF-Connecting-IP, so it cannot be forged.
    return `ip:${cfAwareClientIp(req)}`;
  },
  cookieName: "x-csrf-token",
  // [BUG 2026-11-07] The CSRF cookie attributes used to be hard-coded
  // `secure: true` + `sameSite: "none"`, unlike the session cookie. On the test
  // stack (`NODE_ENV=test`, http://localhost:5173) WebKit REFUSES to store a
  // Secure cookie, so double-submit never sent the cookie → `403 Invalid CSRF
  // token` and every WebKit smoke failed (run 42362200951). One source with the
  // session: production stays `secure` + `SameSite=None`, dev/test use
  // non-Secure + Lax.
  cookieOptions: authCookieOptions(),
  size: 64,
  ignoredMethods: ["GET", "HEAD", "OPTIONS"],
  getCsrfTokenFromRequest: (req) => String(req.headers['csrf-token'] ?? ''),
  // [docs/44 H] Conversation-token requests are bearer-authorised, not cookie
  // requests. Their proof is verified by the route; CSRF does not apply. A
  // forged header on a cookie route still hits that route's own auth gate.
  skipCsrfProtection: (req) => isConversationTokenHttpRequest({
    headers: req.headers as Record<string, unknown>,
    method: req.method,
    path: req.path,
  }),
});

// [docs/35 Phase 3] OHTTP is mounted BEFORE the global CSRF layer: its envelope
// is opaque and the gateway carries no cookie/header that could be verified here.
// With `OHTTP_TOKEN_MODE=off` only `/relay` gets auth + CSRF; a scoped token is
// printed by the server and the gateway validates the internal relay header.
// Without OHTTP_ENABLED=1 the router is not mounted at all (a 404 path, not 403).
const ohttpConfig = loadOhttpConfig();
// [audit N9-01] `utils/clientIp.ts` uses the internal relay token to make sure a
// client tag really came from the relay (not invented through the gateway).
setOhttpInternalToken(ohttpConfig?.internalToken);
const pirConfig = loadPirConfig();
if (ohttpConfig) {
  app.use(
    "/api/ohttp",
    createOhttpRouter(ohttpConfig, {
      relayGuards:
        ohttpConfig.tokenMode === "off" ? [requireAuth, doubleCsrfProtection] : [],
      // [docs/37 §37.4 P7] With the separate relay process (`nyx-ohttp-relay`)
      // the API does not mount /relay: the client uses VITE_OHTTP_RELAY_URL, and
      // there is no second path through this process.
      exposeRelay: process.env.OHTTP_RELAY_EXTERNAL !== "1",
    }),
  );
}

/** Cookies that can authenticate a request (see `requireAuth`). */
const SESSION_COOKIES = ['at', 'rt'] as const;

function hasSessionCookie(req: Request): boolean {
  return SESSION_COOKIES.some((name) => Boolean(req.cookies?.[name]));
}

app.use((req, res, next) => {
  // [PAYMENTS CRYPTO-ONLY] The Tripay webhook exemption is gone — NOWPayments only.
  if (req.path === '/api/subscriptions/nowpayments-webhook') {
    return next();
  }
  // [docs/42] PIR and KT-search queries over OHTTP carry no cookie: the relay
  // drops client headers and the identity is a scoped OHTTP token INSIDE the
  // envelope (`requireAuth` refuses that token outside the OHTTP allowlist).
  // CSRF protects against cookie ambient authority, so it is skipped ONLY when
  // there is no session cookie at all — with one, the cookie path still needs CSRF.
  if (
    (/^\/api\/pir\/[a-z0-9_-]+\/(manifest|query)$/.test(req.path) ||
      req.path === '/api/keys/kt/search') &&
    !hasSessionCookie(req)
  ) {
    return next();
  }
  doubleCsrfProtection(req, res, next);
});

// [docs/30 §30.5 WS-A] Key Transparency proof proxy. Mounted BEFORE the more
// general keys router so `/api/keys/kt/*` does not fall into `/:something`.
app.use("/api/keys/kt", ktQueryRouter);

// The keys router MUST be mounted below doubleCsrfProtection. It used to sit
// before the CSRF layer → pre-key mutations could be CSRFed cross-site
// (SameSite=None cookie + urlencoded form without a preflight).
app.use("/api/keys", keysRouter);
app.use("/api/call-tokens", callTokensRouter);
// PIR mounts after the CSRF layer: an OHTTP query carries no cookie and is
// explicitly exempted above (only when no session cookie exists); a cookie-based
// request still needs CSRF.
if (pirConfig) {
  app.use("/api/pir", createPirRouter(pirConfig));
}

app.get("/api/csrf-token", (req: Request, res: Response) => {
  const csrfToken = generateCsrfToken(req, res);
  res.json({ csrfToken });
});

// Uploaded media lives in R2 and is served from `R2_PUBLIC_DOMAIN`. There is no
// local static directory any more: the old `/uploads` route served a disk path
// nothing wrote to, under the API origin, with a one-year immutable cache.

// === DISABLE CACHING FOR API ===
app.use("/api", (req, res, next) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");
  res.set("Surrogate-Control", "no-store");
  next();
});

// === ROUTES ===
// [docs/40] Kill switch: without LINK_HISTORY_ENABLED the five link-history
// endpoints do not exist (404) — not 403 — so the client treats the feature as
// unavailable (`history: none`).
if (env.linkHistoryEnabled) {
  app.use("/api/auth/link/history", linkHistoryRouter);
}
app.use("/api/auth", authRouter);
app.use("/api/auth", webauthnRouter);
app.use("/api/users", usersRouter);
app.use("/api/conversations", conversationsRouter);
app.use("/api/messages", messagesRouter);
app.use("/api/presence", presenceLimiter, presenceRouter);
app.use("/api/uploads", uploadsRouter);
app.use("/api/backup", backupRouter);
app.use("/api/previews", previewsRouter);
app.use("/api/push", pushLinksRouter);
app.use("/api/session-keys", sessionKeysRouter);
// [BURNER 2026-10-18] Burner room status — a destroy gate that does not depend
// on a socket (guest offline / reload / stale membership).
app.use("/api/burner", burnerRouter);
app.use("/api/reports", reportRoutes);
app.use("/api/admin", adminRouter);
app.use("/api/sessions", sessionsRouter);
app.use("/api/subscriptions", subscriptionsRouter);
app.use("/api/stories", storiesRoutes);
app.use("/api/system", systemRouter);
app.use("/.well-known", wellKnownRouter);

// === HEALTH CHECK ===
app.get("/health", (_req: Request, res: Response) => {
  // Stable machine-readable value: probes and runbooks parse this body.
  res.json({ status: "ok" });
});

// Liveness: the Node process is alive (no dependencies) — an explicit probe alias.
app.get("/health/live", (_req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  res.json({ status: "live" });
});

// Readiness: Redis + Postgres actually answer. Used by EXTERNAL monitors
// (outside the VPS). 503 when either fails/times out; detail goes to the server
// log only, and the public body is deliberately minimal so topology does not leak.
app.get("/health/ready", async (_req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  const { ok, failed } = await checkReadiness([
    {
      name: "redis",
      run: async () => {
        if (!redisClient.isReady) throw new Error("redis not ready");
        await redisClient.ping();
      },
    },
    { name: "postgres", run: () => prisma.$queryRaw`SELECT 1` },
  ]);
  if (!ok) {
    console.warn("[health] not ready:", failed.join(","));
    return res.status(503).json({ status: "unready" });
  }
  res.json({ status: "ready" });
});

// === GENERIC ERROR HANDLING ===
app.use((err: Error & { type?: string, status?: number, code?: string }, _req: Request, res: Response, _next: NextFunction) => {
  if (err.code === 'EBADCSRFTOKEN') {
    return res.status(403).json({ error: 'Invalid CSRF token' });
  }
  if (err?.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Invalid JSON" });
  }
  if (err?.status && err?.message) {
    return res.status(err.status).json({ error: err.message });
  }

  console.error("❌ Server Error:", err);
  res.status(500).json({ error: "Internal server error" });
});

export default app;
