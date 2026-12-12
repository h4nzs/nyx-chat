import rateLimit from 'express-rate-limit'
import { env } from '../config.js'
import { RedisStore } from 'rate-limit-redis'
import { redisClient } from '../lib/redis.js'
import { Request, Response, NextFunction } from 'express';
import { clientRateLimitTag } from '../utils/clientIp.js'
import { searchRateKey } from '../utils/searchRateKey.js'
import { ADMIN_CLEANUP, incCounter } from '../utils/metrics.js'

// Secure IP Extractor: prioritas pada CF-Connecting-IP — melalui edge/tunnel
// Cloudflare header ini SELALU ditimpa CF dengan IP klien asli (tidak bisa
// dipalsukan), sedangkan X-Forwarded-For membawa entri palsu di posisi depan
// sehingga req.ip (hasil trust proxy) bisa jatuh ke entri terkontrol penyerang
// bila trafik tidak melewati lapisan nginx yang menormalkan XFF.
//
// [docs/30 §30.12 WS-H] Yang di-key bukan alamatnya, melainkan **tag HMAC
// pepper** dari alamat itu (`clientIpTag`): `RedisStore` menulis
// `rl:general:<key>` ke Redis, jadi IP mentah di sini = daftar alamat klien di
// snapshot Redis (melanggar kriteria audit "tidak ada IP di DB/Redis").
// [audit N8-02] Trafik OHTTP tiba lewat loopback sehingga IP-nya sama untuk
// semua klien; `clientRateLimitTag` memakai subjek token OHTTP (per akun) untuk
// jalur itu dan tetap IP untuk trafik biasa. Tanpa ini, satu klien yang
// memverifikasi banyak kontak menghabiskan bucket bersama 300/15 menit.
const secureKeyGenerator = (req: Request): string => clientRateLimitTag(req);

// Helper: Skip kalo di development ATAU kalau requestnya cuma OPTIONS (CORS Preflight)
const skipRules = (req: Request) => {
  return env.nodeEnv === 'development' || req.method === 'OPTIONS';
};

// Presence and payload acks have their own buckets: presence long-polls every
// few seconds and an ack flushes after each burst of messages, so both would
// otherwise drain the shared API budget and make send and history return 429
// (docs/44 review 2026-12-11). Acks stay capped by the per-token 120/min bucket
// in `routes/messages.ts`; this only keeps them out of the general one.
const ACK_PATH = /^\/messages\/[^/]+\/ack\/?$/;
const skipGeneralRules = (req: Request) => skipRules(req) || req.path.startsWith('/presence') || ACK_PATH.test(req.path);

// 1. General Limiter: Untuk semua route API umum
// Batas: 300 request per 15 menit per IP (default produksi).
//
// [nightly 42362200951] Load test k6 menjalankan 100 VU dari SATU IP runner,
// sehingga bucket 300/15 menit habis dalam ~1 menit dan 92% request dijawab 429
// — gate relay lalu mengukur limiter, bukan relay. `GENERAL_RATE_LIMIT_MAX`
// hanya dinaikkan di stack ephemeral nightly (bukan default, bukan dimatikan),
// karena beban nyata datang dari banyak IP klien, bukan satu host.
const generalMax = Number(process.env.GENERAL_RATE_LIMIT_MAX || 300);

/** Batas umum per IP; nilai env harus positif (salah ketik tidak boleh mematikan limiter). */
export const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 menit
  max: Number.isFinite(generalMax) && generalMax > 0 ? generalMax : 300,
  standardHeaders: true, // Return rate limit info in the `RateLimit-*` headers
  legacyHeaders: false, // Disable the `X-RateLimit-*` headers
  skip: skipGeneralRules,
  keyGenerator: secureKeyGenerator,
  validate: { trustProxy: false },
  message: {
    error: 'Too many requests, please try again later.'
  },
  store: new RedisStore({
    prefix: 'rl:general:',
    sendCommand: (...args: string[]) => redisClient.sendCommand(args)
  })
})

// 1b. Presence limiter: a long poll is a held connection, not a bursty read.
//
// Each open conversation sends one request per 4 s (~15/min); 2400 per 15 min
// per client tag leaves room for a NAT with several concurrent chats while
// still bounding connection pressure. The per-membership bucket in
// `routes/presence.ts` is the tighter cap; this one protects the process.
const presenceMax = Number(process.env.PRESENCE_RATE_LIMIT_MAX || 2400);

export const presenceLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number.isFinite(presenceMax) && presenceMax > 0 ? presenceMax : 2400,
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipRules,
  keyGenerator: secureKeyGenerator,
  validate: { trustProxy: false },
  message: { error: 'PRESENCE_RATE_LIMIT: Too many presence requests. Please wait.' },
  store: new RedisStore({
    prefix: 'rl:presence:',
    sendCommand: (...args: string[]) => redisClient.sendCommand(args)
  })
})
// 2. Auth Limiter: Sangat Ketat untuk Login/Register/Restore
// Batas: 20 request per jam per IP (Dinaikkan agar tidak mudah terblokir)
export const authLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 jam
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipRules,
  keyGenerator: secureKeyGenerator,
  validate: { trustProxy: false },
  message: {
    error: 'Too many login attempts. Please try again after an hour.'
  },
  store: new RedisStore({
    prefix: 'rl:auth:',
    sendCommand: (...args: string[]) => redisClient.sendCommand(args)
  })
})

// 3. Upload Limiter: Mencegah spam upload file
// Batas: 20 upload per jam
export const uploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  skip: skipRules,
  keyGenerator: secureKeyGenerator,
  validate: { trustProxy: false },
  message: {
    error: 'Upload limit reached. Please wait a while.'
  },
  store: new RedisStore({
    prefix: 'rl:upload:',
    sendCommand: (...args: string[]) => redisClient.sendCommand(args)
  })
})

// 4. [AUDIT 2026-10-24] Pembuatan identitas GUEST (`POST /api/auth/burner`).
//
// Tanpa limiter khusus, satu IP bisa membuat ratusan guest (generalLimiter
// 300/15 menit) dan tiap guest punya bucket chat sendiri — jadi semua batas
// per-user tidak membatasi siapa pun. 30/jam cukup untuk manusia yang membuka
// beberapa link burner, dan menutup pembuatan identitas massal.
export const burnerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipRules,
  keyGenerator: secureKeyGenerator,
  validate: { trustProxy: false },
  message: {
    error: 'Too many burner sessions from this network. Try again later.'
  },
  store: new RedisStore({
    prefix: 'rl:burner:',
    sendCommand: (...args: string[]) => redisClient.sendCommand(args)
  })
})

// 5. [R6 2026-10-15] Admin cleanup limiter.
//
// Endpoint `POST /api/admin/cleanup` kini benar-benar menghapus baris (termasuk
// akun dorman), jadi menebak `x-admin-key` harus lambat: 5 percobaan per jam per
// IP. Limiter umum (`generalLimiter`, 300/15 menit) terlalu longgar untuk satu
// operasi destruktif.
//
// Sengaja TANPA `RedisStore`, berbeda dari limiter lain: kalau Redis mati,
// `rate-limit-redis` melempar dan endpoint ops justru gagal 500 saat paling
// dibutuhkan. NYX berjalan satu instance (`docs/10`), jadi hitungan in-memory
// sudah menutup tujuan limiter di sini (memperlambat brute-force kunci), tanpa
// menambah ketergantungan yang bisa mematikannya.
/**
 * [docs/35 Fase 4] Batas pencarian PER AKUN: 30/menit.
 *
 * Limiter umum menghitung per IP, sehingga satu akun di balik NAT/CGNAT bisa
 * memborong jatah bersama, sementara banyak akun dari satu IP (kantor, VPN)
 * saling memblokir. Pencarian adalah endpoint enumerasi, jadi batasnya harus
 * melekat pada akun. Kunci = tag HMAC (`utils/searchRateKey.ts`).
 */
export const searchLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipRules,
  keyGenerator: searchRateKey,
  validate: { trustProxy: false },
  message: { error: 'SEARCH_RATE_LIMITED: Too many searches. Please wait a minute.' },
  store: new RedisStore({
    prefix: 'rl:search:',
    sendCommand: (...args: string[]) => redisClient.sendCommand(args)
  })
})

/**
 * [docs/42 WP5] Batas query PIR PER AKUN: 120/menit.
 *
 * Satu pencarian PIR = 3 slot × 2 server = **6** request query, jadi batas
 * 30/menit milik `searchLimiter` hanya memberi 5 pencarian/menit. Limiter ini
 * menghitung 20 pencarian/menit pada beban yang sama.
 *
 * Sengaja TIDAK memakai `searchIpLimiter`: seluruh trafik PIR lewat gateway
 * OHTTP, sehingga semua klien tampak berasal dari satu IP dan batas per-IP akan
 * memblokir semua orang sekaligus.
 */
export const pirQueryLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipRules,
  keyGenerator: searchRateKey,
  validate: { trustProxy: false },
  message: { error: 'SEARCH_RATE_LIMITED: Too many private searches. Please wait a minute.' },
  store: new RedisStore({
    prefix: 'rl:pir-query:',
    sendCommand: (...args: string[]) => redisClient.sendCommand(args)
  })
})

/**
 * Batas per IP: 90/menit. Bukan pengganti batas akun, melainkan penahan
 * pembuatan banyak akun untuk mengakali batas akun di satu host.
 */
export const searchIpLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 90,
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipRules,
  keyGenerator: secureKeyGenerator,
  validate: { trustProxy: false },
  message: { error: 'SEARCH_RATE_LIMITED: Too many searches from this network.' },
  store: new RedisStore({
    prefix: 'rl:search-ip:',
    sendCommand: (...args: string[]) => redisClient.sendCommand(args)
  })
})

/**
 * [audit N7-01] Batas pengambilan bukti KT: 240/menit per IP.
 *
 * Route `POST /api/keys/kt/search` sengaja **tanpa akun** (bukti log KT adalah
 * data publik; yang ingin disembunyikan adalah "akun mana tertarik pada hash
 * siapa"). Karena itu ia tidak bisa memakai `generalLimiter` bersama: satu
 * klien yang memverifikasi ratusan kontak akan menghabiskan bucket group sync
 * dan PIR. Store terpisah + batas lebih longgar membuat ledakan permintaan bukti
 * tidak menyeret route lain; relay OHTTP tetap membatasi tiap klien 120/menit.
 */
export const ktProofLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 240,
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipRules,
  keyGenerator: secureKeyGenerator,
  validate: { trustProxy: false },
  message: { error: 'KT_PROOF_RATE_LIMITED: Too many proof requests. Please wait a minute.' },
  store: new RedisStore({
    prefix: 'rl:ktproof:',
    sendCommand: (...args: string[]) => redisClient.sendCommand(args)
  })
})

export const adminCleanupLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipRules,
  keyGenerator: secureKeyGenerator,
  validate: { trustProxy: false },
  handler: (req: Request, res: Response, _next: NextFunction) => {
    // Terhitung supaya percobaan brute-force terlihat di dashboard, bukan hanya
    // di respons klien yang menyerang.
    incCounter(ADMIN_CLEANUP, { result: 'rate_limited' })
    res.status(429).json({ error: 'Too many cleanup attempts. Try again later.' })
  }
})


