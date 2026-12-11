// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
import express, { Express, Request, Response, NextFunction } from "express";
import compression from "compression";
import cookieParser from "cookie-parser";
import logger from "morgan";
import cors from "cors";
import helmet from "helmet";
import mime from "mime";
import { rateLimit } from "express-rate-limit";
import { doubleCsrf } from "csrf-csrf";
import { env } from "./config.js";
import path from "path";
import { prisma } from "./lib/prisma.js";
import { redisClient } from "./lib/redis.js";
import { checkReadiness } from "./utils/readiness.js";
import { purgeSealedUserRows } from "./utils/routingIdentity.js";
// [AUDIT media purge] Cleanup manual memakai jalur objek R2 yang sama dengan cron.
import { deleteObjectsAndForget, purgeUserCloudObjects, type UploadLedgerDb } from "./utils/uploadsLedger.js";
import { authorizeAdminCleanup } from "./utils/adminCleanupAuth.js";
import { runCleanup } from "./jobs/cleanup.js";
import { ADMIN_CLEANUP, incCounter } from "./utils/metrics.js";
import { authCookieOptions } from "./utils/sessionUtils.js";
import { CONVERSATION_TOKEN_HEADERS, isConversationTokenHttpRequest } from "./utils/conversationAuth.js";

import authRouter from "./routes/auth.js";
// [docs/40] Arsip riwayat perangkat hasil link — dimount SEBELUM `/api/auth`
// supaya `/api/auth/link/history/*` tidak jatuh ke router auth yang umum.
import linkHistoryRouter from "./routes/linkHistory.js";
import usersRouter from "./routes/users.js";
import conversationsRouter from "./routes/conversations.js";
// [docs/37 §37.3.3] Sync/token grup anonim — sengaja TANPA cookie/JWT.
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
// [docs/43 T3] tukar token opaque notifikasi menjadi id percakapan.
import pushLinksRouter from "./routes/pushLinks.js";
import sessionKeysRouter from "./routes/sessionKeys.js";
import burnerRouter from "./routes/burner.js";
import sessionsRouter from "./routes/sessions.js";
// [docs/30 §30.9 WS-E(2)] Penerbit alamat relay panggilan (token, bukan userId).
import callTokensRouter from "./routes/callTokens.js";
// [docs/35 Fase 3] OHTTP — router hanya dipasang bila OHTTP_ENABLED=1.
import createOhttpRouter from "./routes/ohttp.js";
import { loadOhttpConfig } from "./ohttp/config.js";
import { setOhttpInternalToken } from "./ohttp/clientTag.js";
// [docs/42 WP5] PIR dua server — proxy ke sidecar role A/B, hanya bila PIR_ENABLED=1.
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

// [docs/43 T6] Jangan kompres /api: token CSRF di JSON + input yang bisa
// dipantulkan adalah kelas BREACH. Ciphertext sendiri high-entropy sehingga
// kompresi tidak menghemat berarti; aset statis tetap dikompres.
app.use(compression({
  filter: (req, res) => !req.path.startsWith('/api') && compression.filter(req, res),
}));

// Trust Proxy: tepat 2 hop — nginx (socket) + Cloudflare edge.
// JANGAN `true`: XFF di-append di tiap hop sehingga entri paling kiri bisa
// dipalsukan klien untuk bypass semua rate limit berbasis IP (temuan H1).
// Dengan jumlah hop eksak, entri XFF palsu di kiri diabaikan Express.
app.set('trust proxy', 2);

// === SECURITY / CORS ===
const isProd = env.nodeEnv === 'production';

// Ambil origin untuk WebSocket secara dinamis
let wsOrigin = 'ws://127.0.0.1:4000';
if (env.appUrl) {
  try {
    const url = new URL(env.appUrl);
    wsOrigin = `${url.protocol === 'https:' ? 'wss' : 'ws'}://${url.host}`;
  } catch {
    console.error("Invalid APP_URL provided for CSP:", env.appUrl);
  }
}

// Gunakan Helmet untuk header keamanan dasar
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      // [AUDIT F-10 residual, ditutup] unsafe-inline DIHAPUS dari script-src.
      // index.html tidak punya <script> inline sama sekali (satu-satunya skrip
      // adalah modul eksternal `/assets/…` / `/src/main.tsx`), dan registerSW
      // PWA memakai `registerSW.js` eksternal (`injectRegister: 'script-defer'`).
      // style-src tetap memakai unsafe-inline untuk blok <style> loader.
      scriptSrc: [
        "'self'",
        "'wasm-unsafe-eval'", // Diperlukan untuk modul crypto WASM
        // [AUDIT F-10] Wildcard Cloudflare dibuang: host yang benar-benar
        // dipakai (Turnstile + Web Analytics) sudah disebut eksplisit.
        "https://challenges.cloudflare.com",
        "https://static.cloudflareinsights.com",
        "https://cloudflareinsights.com",
        isProd ? "" : "'unsafe-eval'" // Dev mode kadang butuh eval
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
      // Matikan upgradeInsecureRequests jika di local/http agar tidak force HTTPS
      ...(isProd ? { upgradeInsecureRequests: [] } : {}),
    },
  },
  // Izinkan resource diload cross-origin (misal gambar avatar)
  crossOriginResourcePolicy: { policy: "cross-origin" },
}));

app.disable('x-powered-by');
// [docs/43 T4] Header fingerprint non-standar (X-Edge-Relay/X-Sec-Protocol/
// X-Powered-By) dihapus dari Express DAN nginx: tidak ada nilainya untuk
// klien, tetapi menamai stack internal dan mempermudah fingerprinting.

// [AUDIT 2026-10-24] Allowlist origin hidup di SATU tempat
// (`utils/allowedOrigin.ts`). Dulu daftar ini disalin identik di gateway
// socket.io; menambah origin di satu sisi membuat transport lain memblokir
// tanpa error yang jelas (kasus `x-group-token` tercatat di riwayat file ini).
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
    // [SELF-HOST FIX 2026-10-15] Klien web mengirim header versi build ini di
    // SETIAP request REST (`web/src/lib/clientVersion.ts`, dikonsumsi
    // `middleware/clientVersion.ts`). Karena app dan API beda origin
    // (app.nyx-app.my.id → api.nyx-app.my.id), preflight OPTIONS memeriksa
    // daftar ini: tanpa whitelist, browser memblokir SEMUA panggilan API dengan
    // "Request header field x-nyx-client-version is not allowed by
    // Access-Control-Allow-Headers" — halaman jadi kosong tanpa pesan jelas.
    "x-nyx-client-version",
    "if-none-match",
    "x-group-token",
    // [BUGFIX CORS 2026-10-02] Header capability/ blind-auth WAJIB di-whitelist
    // — tanpa ini preflight OPTIONS gagal dan SEMUA request ber-header ini
    // diblokir browser (terlihat di log: add-participant → key-rotation & PUT
    // details NetworkError → metadata era baru tak pernah sampai ke server →
    // anggota baru gagal decrypt metadata & gagal kirim).
    "x-admin-token",
    // [audit F-14/04 · drift #18] `x-delivery-tokens` dihapus dari protokol
    // (hard cut token grup per-anggota); menyisakannya hanya memperluas
    // permukaan preflight tanpa ada klien yang mengirimnya.
    "x-delete-token",
    // [docs/44 §44.16.2] Conversation-token auth. All four are read by
    // `utils/conversationAuth.ts`; without the preflight allowlist the browser
    // blocks send/fetch/receipts on a different API origin.
    ...Object.values(CONVERSATION_TOKEN_HEADERS),
  ],
  // Tidak ada header respons non-sederhana yang perlu dibaca klien: manifest
  // PIR kini `no-store` (docs/42 WP5), jadi ETag tidak diekspos lagi.
  exposedHeaders: [],
});

app.use(corsMiddleware);

// Global rate limiter for non-API routes (e.g. static assets, health checks if not under /api)
// This prevents conflict with the Redis-backed generalLimiter used for /api
if (isProd) {
  app.use(
    /^\/(?!api\/).*/, // Apply to everything EXCEPT paths starting with /api/
    rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 1000, // Capped at 1000 to prevent resource exhaustion via CF Tunnel bypass.
      standardHeaders: true,
      legacyHeaders: false,
      validate: { trustProxy: false },
      // Keying tahan-palsu sama seperti limiter /api (CF-Connecting-IP dulu),
      // dan sama-sama **tag HMAC** — bukan alamat klien (docs/30 §30.12 WS-H).
      keyGenerator: (req) => clientIpTag(req)
    })
  );
}

// === MIDDLEWARE ===
// Morgan hanya di development — di prod `dev` mencatat URL penuh termasuk query
// param sensitif (mis. identifier pada recover challenge).
if (!isProd) {
  app.use(logger("dev"));
}
app.use(cookieParser());

// Body Parser Split: Uploads butuh limit besar, lainnya kecil (Security)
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

// [R2 2026-10-15] Gerbang versi klien. Dipasang SEBELUM CSRF dan sebelum router
// mana pun: klien yang terlalu tua ditolak lebih awal (HTTP 426 +
// `CLIENT_TOO_OLD`), jadi ia mendapat pesan "perbarui" yang jelas alih-alih
// perilaku setengah jalan (mis. kehilangan kunci grup tanpa error). Gerbang mati
// bila `MIN_CLIENT_VERSION` tidak diset, dan klien yang tidak mengirim header
// versi tetap lolos — lihat `utils/clientVersion.ts` untuk alasan lengkapnya.
// [D1 2026-10-27] `CLIENT_VERSION_REQUIRE_MUTATIONS=1` membuat mutasi tanpa
// header versi ditolak (baca tetap lolos). Default mati: perilaku lama tidak
// berubah sampai operator memilihnya saat cutover.
app.use("/api", clientVersionGate(() => ({
  minimumVersion: process.env.MIN_CLIENT_VERSION,
  requireMutations: process.env.CLIENT_VERSION_REQUIRE_MUTATIONS === '1',
})));

// [docs/37 §37.3.3] Router grup token-first dipasang SEBELUM lapisan CSRF:
// seluruh endpoint-nya diautentikasi possession token di body (sync/refresh/
// membership) atau capability admin di header, jadi tidak ada cookie sesi yang
// bisa dipakai untuk CSRF. Jangan menaruh route ber-cookie di prefix ini.
app.use("/api/groups", groupsRouter);

app.use((req, res, next) => {
  res.setTimeout(30000, () => {
    res.status(408).send({ error: "Request Timeout" });
  });
  next();
});

/**
 * Pemeliharaan manual untuk operator (docs/10 §10.13): jalankan **putaran
 * pembersihan yang sama** dengan cron `systemSweeper` tanpa menunggu jam 00:00.
 *
 * Dulu endpoint ini hanya memvalidasi kunci lalu menjawab "Cleanup triggered"
 * tanpa melakukan apa pun — jawaban sukses untuk pekerjaan yang tidak terjadi.
 * Sekarang ia memanggil `runCleanup` (satu implementasi dengan cron) dan
 * mengembalikan hitungan per jenis baris + kegagalan per langkah, jadi operator
 * bisa membuktikan pekerjaannya benar dari respons, bukan dari asumsi.
 *
 * Otorisasi: `x-admin-key` (perbandingan timing-safe, fail-closed bila rahasia
 * server kosong). [R6 2026-10-15] Kebijakannya dipindah ke fungsi murni
 * `utils/adminCleanupAuth.ts` supaya bisa diuji, dan dikeraskan karena endpoint
 * ini destruktif: rahasia TERPISAH (`ADMIN_CLEANUP_SECRET`, fallback
 * `CHAT_SECRET` untuk kompatibilitas), allow-list IP OPSIONAL
 * (`ADMIN_CLEANUP_IP_ALLOWLIST`), rate limit khusus (`adminCleanupLimiter`,
 * 5/jam), plus metrik + log audit. Endpoint tetap berada sebelum middleware CSRF
 * agar bisa dipanggil dari cron/ops memakai kunci, bukan sesi browser.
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
    // Dua kelas berbeda supaya operator bisa membedakan "salah kunci" dari
    // "konfigurasi belum lengkap" — tanpa mencatat IP atau nilai kunci ke metrik.
    const result = decision.reason === 'secret-not-configured' ? 'error' : 'forbidden';
    incCounter(ADMIN_CLEANUP, { result });
    console.warn(`[Admin] cleanup ditolak (${decision.reason})`);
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
    // Kegagalan sebagian dijawab non-2xx: operator harus melihat bahwa ada
    // langkah yang belum bersih, bukan banner "berhasil" di atas pekerjaan separuh.
    const status = report.errors.length > 0 ? 500 : 200;
    incCounter(ADMIN_CLEANUP, { result: report.errors.length > 0 ? 'partial' : 'ok' });
    console.log(
      `[Admin] cleanup manual selesai (rahasia ${decision.dedicatedSecret ? 'khusus' : 'CHAT_SECRET'}): ` +
      `refreshTokens=${report.refreshTokens} sessionKeys=${report.sessionKeys} accounts=${report.accounts} ` +
      `subscriptions=${report.subscriptions} stories=${report.stories} errors=${report.errors.length}`
    );
    res.status(status).json({
      message: report.errors.length > 0 ? "Cleanup selesai dengan kegagalan sebagian" : "Cleanup selesai",
      counts: {
        refreshTokens: report.refreshTokens,
        sessionKeys: report.sessionKeys,
        accounts: report.accounts,
        subscriptions: report.subscriptions,
        stories: report.stories,
        pushSubscriptions: report.pushSubscriptions,
      },
      errors: report.errors,
    });
  } catch (error) {
    incCounter(ADMIN_CLEANUP, { result: 'error' });
    console.error("[Admin] Cleanup gagal:", error);
    res.status(500).json({ error: "Cleanup failed" });
  }
});

// === CSRF Protection ===
const { doubleCsrfProtection, generateCsrfToken } = doubleCsrf({
  getSecret: () => env.csrfSecret,
  // PERBAIKAN: identifier per-KLIEN (bukan "api" global) — sebelumnya semua
  // klien berbagi satu state CSRF sehingga dua tab/klien bisa saling menimpa
  // token (menyebabkan 403 acak saat multi-tab / paralel).
  getSessionIdentifier: (req) => {
    const iid = req.headers['x-nyx-installation-id'];
    if (typeof iid === 'string' && iid.length > 0) return `iid:${iid}`;
    // cfAwareClientIp: XFF bisa dipalsukan di jalur tunnel langsung ke Express;
    // CF-Connecting-IP ditimpa edge Cloudflare sehingga tidak bisa dipalsukan.
    return `ip:${cfAwareClientIp(req)}`;
  },
  cookieName: "x-csrf-token",
  // [BUG 2026-11-07] Atribut cookie CSRF dulu hard-coded `secure: true` +
  // `sameSite: "none"`, berbeda dari cookie sesi. Di stack uji (`NODE_ENV=test`,
  // http://localhost:5173) WebKit MENOLAK menyimpan cookie Secure sehingga
  // double-submit tidak pernah mengirim cookie → `403 Invalid CSRF token` dan
  // semua smoke WebKit merah (run 42362200951). Satu sumber dengan sesi:
  // produksi tetap `secure` + `SameSite=None`, dev/test jadi non-Secure + Lax.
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

// [docs/35 Fase 3] OHTTP di-mount SEBELUM lapisan CSRF global: amplopnya opaque
// dan gateway tidak membawa cookie/header yang bisa diverifikasi di sini. Untuk
// `OHTTP_TOKEN_MODE=off`, hanya `/relay` yang dipasangi auth + CSRF; token
// scoped dicetak server dan gateway memvalidasi header internal relay. Tanpa
// OHTTP_ENABLED=1, router tidak dipasang sama sekali (jalur 404, bukan 403).
const ohttpConfig = loadOhttpConfig();
// [audit N9-01] Token internal relay dipakai `utils/clientIp.ts` untuk memastikan
// tag klien memang berasal dari relay (bukan dikarang lewat gateway langsung).
setOhttpInternalToken(ohttpConfig?.internalToken);
const pirConfig = loadPirConfig();
if (ohttpConfig) {
  app.use(
    "/api/ohttp",
    createOhttpRouter(ohttpConfig, {
      relayGuards:
        ohttpConfig.tokenMode === "off" ? [requireAuth, doubleCsrfProtection] : [],
      // [docs/37 §37.4 P7] Dengan relay proses terpisah (`nyx-ohttp-relay`),
      // API tidak memasang /relay: klien memakai VITE_OHTTP_RELAY_URL, dan
      // tidak ada jalur kedua yang melewati proses ini.
      exposeRelay: process.env.OHTTP_RELAY_EXTERNAL !== "1",
    }),
  );
}

/** Cookie yang bisa mengautentikasi request (lihat `requireAuth`). */
const SESSION_COOKIES = ['at', 'rt'] as const;

function hasSessionCookie(req: Request): boolean {
  return SESSION_COOKIES.some((name) => Boolean(req.cookies?.[name]));
}

app.use((req, res, next) => {
  // [PAYMENTS CRYPTO-ONLY] Exempt Tripay webhook dihapus — hanya NOWPayments.
  if (req.path === '/api/subscriptions/nowpayments-webhook') {
    return next();
  }
  // [docs/42] Query PIR & search KT lewat OHTTP tidak membawa cookie:
  // relay membuang header klien dan identitasnya adalah token OHTTP ber-scope
  // DI DALAM amplop (`requireAuth` menolak token itu di luar allowlist OHTTP).
  // CSRF adalah proteksi terhadap ambient authority cookie, jadi dilewati HANYA
  // bila tidak ada cookie sesi sama sekali — kalau ada, jalur cookie tetap
  // wajib CSRF.
  if (
    (/^\/api\/pir\/[a-z0-9_-]+\/(manifest|query)$/.test(req.path) ||
      req.path === '/api/keys/kt/search') &&
    !hasSessionCookie(req)
  ) {
    return next();
  }
  doubleCsrfProtection(req, res, next);
});

// [docs/30 §30.5 WS-A] Proxy bukti Key Transparency. Di-mount SEBELUM router
// keys yang lebih umum supaya `/api/keys/kt/*` tidak jatuh ke `/:something`.
app.use("/api/keys/kt", ktQueryRouter);

// Keys router HARUS di-mount di bawah doubleCsrfProtection. Sebelumnya
// diletakkan sebelum layer CSRF → mutasi pre-key bisa di-CSRF lintas situs
// (cookie SameSite=None + form urlencoded tanpa preflight).
app.use("/api/keys", keysRouter);
app.use("/api/call-tokens", callTokensRouter);
// PIR dipasang setelah lapisan CSRF: query lewat OHTTP tidak membawa cookie dan
// dikecualikan secara eksplisit di atas (hanya tanpa cookie sesi); request
// berbasis cookie tetap wajib CSRF.
if (pirConfig) {
  app.use("/api/pir", createPirRouter(pirConfig));
}

app.get("/api/csrf-token", (req: Request, res: Response) => {
  const csrfToken = generateCsrfToken(req, res);
  res.json({ csrfToken });
});

// === STATIC FILES (UPLOAD) ===
const uploadsPath = path.resolve(process.cwd(), env.uploadDir);
app.use("/uploads", 
  corsMiddleware, 
  (req, res, next) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  },
  express.static(uploadsPath, {
    index: false,
    maxAge: '1y', // Cache agresif (1 tahun)
    immutable: true, // Beritahu browser bahwa file tidak akan pernah berubah
    setHeaders: (res, filePath) => {
      const mimeType = mime.getType(filePath);
      if (mimeType && !mimeType.startsWith('image/') && !mimeType.startsWith('video/') && !mimeType.startsWith('audio/')) {
        res.setHeader('Content-Disposition', 'attachment');
      }
    }
  })
);

// === DISABLE CACHING FOR API ===
app.use("/api", (req, res, next) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");
  res.set("Surrogate-Control", "no-store");
  next();
});

// === ROUTES ===
// [docs/40] Kill switch: tanpa LINK_HISTORY_ENABLED, kelima endpoint arsip
// riwayat tidak ada (404) — bukan 403 — sehingga klien memperlakukan fitur
// sebagai tidak tersedia (`history: none`).
if (env.linkHistoryEnabled) {
  app.use("/api/auth/link/history", linkHistoryRouter);
}
app.use("/api/auth", authRouter);
app.use("/api/users", usersRouter);
app.use("/api/conversations", conversationsRouter);
app.use("/api/messages", messagesRouter);
app.use("/api/presence", presenceLimiter, presenceRouter);
app.use("/api/uploads", uploadsRouter);
app.use("/api/backup", backupRouter);
app.use("/api/previews", previewsRouter);
app.use("/api/push", pushLinksRouter);
app.use("/api/session-keys", sessionKeysRouter);
// [BURNER 2026-10-18] Status room burner — gerbang destroy yang tidak bergantung
// pada socket (guest offline / reload / membership basi).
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

// Liveness: proses Node hidup (tanpa dependensi) — alias eksplisit untuk probe.
app.get("/health/live", (_req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  res.json({ status: "live" });
});

// Readiness: Redis + Postgres benar-benar menjawab. Dipakai pemantau EKSTERNAL
// (di luar VPS). 503 saat salah satu gagal/timeout; detail hanya ke log server,
// bodi publik sengaja minimal agar tidak membocorkan topologi.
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
