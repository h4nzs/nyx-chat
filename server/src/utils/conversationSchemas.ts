import { z } from 'zod'

const DELIVERY_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/

/** Bentuk ID yang diterima (uuid/nanoid aman); mencegah string sampah ke query. */
export const userIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'Invalid user id')

/**
 * [AUDIT fan-out] Batas anggota per mutasi. Body global 1 MB bisa memuat
 * puluhan ribu id; tanpa cap satu request memicu ribuan upsert + event.
 */
export const MAX_CONVERSATION_PARTICIPANTS = 500

/**
 * [audit] Invites per call: 50, not 500.
 *
 * A create call is one conversation the caller owns; an invite call writes a
 * membership row (plus a multicast frame) per id into a conversation that
 * already exists. The 500 cap let one member turn the route into a row/event
 * amplifier with plain array ids. 50 covers a realistic "add the whole team"
 * call and is bounded enough that the per-token bucket (10 calls/minute) caps
 * the write rate.
 */
export const MAX_INVITE_PARTICIPANTS = 50

/**
 * Skema body untuk membuat percakapan (`POST /api/conversations`).
 *
 * PENTING — apa pun yang dibaca handler dari `req.body` WAJIB terdaftar di
 * sini. `zodValidate` mengganti `req.body` dengan hasil `schema.parse(req.body)`
 * (lihat `utils/validate.ts`), dan `z.object()` tanpa `.passthrough()` MEMBUANG
 * key yang tidak ada di skema. Dulu skema ini ditulis inline di route dan hanya
 * memuat `userIds`/`isGroup`/`encryptedMetadata`/`initialSession`/
 * `deliveryTokens`, sementara handler membaca `req.body.adminSecretHash`:
 * nilainya selalu `undefined` sehingga SETIAP pembuatan grup dijawab
 * `400 adminSecretHash required for groups` — walau klien mengirimnya
 * (terbukti di produksi 2026-10-16: `POST /api/conversations` → 400, log klien
 * "Failed to create group: adminSecretHash required for groups").
 *
 * Dipisah dari route supaya bisa diuji sebagai perilaku tanpa Postgres/Redis
 * (`tests/conversationCreateSchema.test.ts`) — pola yang sama dengan
 * `utils/groupAccess.ts` dan `utils/adminCapability.ts`.
 */
export const conversationSchema = z.object({
  id: z.string().optional(),
  isGroup: z.boolean().optional(),
  encryptedMetadata: z.string().nullable().optional(),
})

// [T3b] Delivery tokens: creator issues one opaque token per invited member.
// Server stores (conversationId, token) — it cannot link token → identity
// beyond the routing-only row it is told to create. TOKEN-FIRST: discovery
// adalah possession token, bukan join userId (26.8.1 trigger #1 tertutup).
export const deliveryTokenSchema = z.string().regex(DELIVERY_TOKEN_RE)

/**
 * User yang diminta masuk grup WAJIB punya delivery token. Tanpa baris token,
 * klien penerima melihat grup tetapi tidak bisa membaca/menyinkronkannya
 * (phantom member). Dedupe sekaligus, karena daftar userId dari body boleh
 * berulang.
 */
export function missingDeliveryTokens(
  userIds: readonly string[],
  tokens: Record<string, string> | undefined,
): string[] {
  const unique = Array.from(new Set(userIds))
  return unique.filter((userId) => typeof tokens?.[userId] !== 'string')
}

/**
 * Sesi awal percakapan yang dikirim pembuat (distribusi kunci per perangkat).
 *
 * [AUDIT PASS 4 — N4-01] Bentuk di sini hanya lapisan pertama: `z.record` tanpa
 * batas menerima puluhan ribu entri. Representasi/nilai (base64, ≤8 KB, dan
 * **pemilik perangkat harus peserta**) divalidasi `authorizeInitialSessionKeys`
 * di handler, karena butuh query `Device`. Cap entri di sini supaya body besar
 * ditolak sebelum transaksi.
 */
export const initialSessionSchema = z.object({
  sessionId: z.string().min(1).max(128),
  initialKeysPerDevice: z.record(z.string().min(1).max(128), z.string().min(1).max(8192))
    .refine((keys) => Object.keys(keys).length <= 500, { message: 'too many initial keys (max 500)' }),
  initiatorCiphertextsPerDevice: z.record(z.string().min(1).max(128), z.string().min(1).max(8192)),
})

/**
 * Body `POST /api/conversations` — daftar key ini adalah satu-satunya yang
 * sampai ke handler; key di luar daftar ini hilang saat parse.
 */
export const createConversationBodySchema = conversationSchema
  .pick({ isGroup: true, encryptedMetadata: true })
  .extend({
    userIds: z.array(userIdSchema).min(1).max(MAX_CONVERSATION_PARTICIPANTS),
    initialSession: initialSessionSchema.optional(),
    // [T3b] Map userId -> delivery token, issued client-side by the creator.
    // NOTE Zod 4: argumen pertama z.record = schema KEY (userId), jadi harus
    // string biasa — `deliveryTokenSchema` hanya untuk VALUE (token 43-char, 256-bit).
    deliveryTokens: z.record(userIdSchema, deliveryTokenSchema)
      .refine((map) => Object.keys(map).length <= MAX_CONVERSATION_PARTICIPANTS, {
        message: `too many delivery tokens (max ${MAX_CONVERSATION_PARTICIPANTS})`,
      })
      .optional(),
    // [26.9 RBAC] SHA-256 hex dari admin capability token buatan creator.
    // Sengaja hanya `z.string()`: pemeriksaan bentuk (64-hex lowercase) tetap di
    // handler agar pesan errornya spesifik ("Invalid adminSecretHash format"),
    // sementara pesan "adminSecretHash required for groups" tetap muncul untuk
    // permintaan yang benar-benar tidak mengirimkannya.
    adminSecretHash: z.string().optional(),
  })

/** Body `POST /api/conversations/:id/participants`. */
export const addParticipantsBodySchema = z.object({
  userIds: z.array(userIdSchema).min(1).max(MAX_INVITE_PARTICIPANTS),
  deliveryTokens: z.record(userIdSchema, deliveryTokenSchema)
    .refine((map) => Object.keys(map).length <= MAX_INVITE_PARTICIPANTS, {
      message: `too many delivery tokens (max ${MAX_INVITE_PARTICIPANTS})`,
    })
    .optional(),
  targetRecipients: z.array(userIdSchema).max(MAX_INVITE_PARTICIPANTS).optional(),
})

/** Body `PUT /api/conversations/:id/details`. */
export const updateConversationDetailsBodySchema = z.object({
  encryptedMetadata: z.string().nullable().optional(),
  targetRecipients: z.array(userIdSchema).max(MAX_CONVERSATION_PARTICIPANTS).optional(),
})

/** Body `DELETE /api/conversations/:id/participants/:userId` (boleh tanpa body). */
export const removeParticipantBodySchema = z.object({
  targetRecipients: z.array(userIdSchema).max(MAX_CONVERSATION_PARTICIPANTS).optional(),
}).optional()
