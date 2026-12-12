// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/28 TIER 0 — AT-REST SECRETS]
 *
 * One place for every value that historically sat in the NYX DB as plaintext or
 * an unkeyed hash. The goal is one thing: **a database dump alone is not
 * enough** to read them (adversary A1 in docs/28-db-dump-threat-model.md).
 *
 * Three primitives, matching what each value needs:
 *
 *  1. `pepperedIdentifier()` — HMAC-SHA256(pepper, value) for values that only
 *     need to be *compared* (username blind index, IP, device fingerprint).
 *     The input has low entropy (IP/fingerprint/human username), so an unkeyed
 *     hash can be enumerated. The pepper lives in env, never in the DB.
 *
 *  2. `hashCredentialToken()` — SHA-256 hex of a random ≥128-bit token held by
 *     the client (group authSecret, message deleteSecret). The repo already used
 *     this pattern for `adminSecretHash`: the raw token never persists server-side.
 *     A 256-bit token cannot be brute-forced, so no pepper is needed.
 *
 *  3. `sealAtRest()` / `openAtRest()` — deterministic AEAD (XChaCha20-Poly1305,
 *     nonce = HMAC(seal key, plaintext)). For values the server MUST read back
 *     (e.g. routing identity): equally unreadable from a dump, yet reversible
 *     for lookup and functionality.
 *
 * [docs/43 §43.3.3] One seal envelope shape: `ENC2:<keyId>:<base64url(nonce||ct)>`
 * with AEAD AAD `NYX_AT_REST_ENV_V2:<keyId>`.
 *
 *   - Without a key ring: key id `p1` is derived from `NYX_AT_REST_PEPPER`.
 *   - With a key ring (`NYX_AT_REST_KEYRING` or its custody file, see
 *     `utils/keyCustody.ts`): operator keys, and `p1` is still loaded so rows
 *     written before the ring was installed remain readable.
 *
 * Because the nonce is deterministic, same value + same key → same ciphertext, so
 * a lookup needs only the single `sealAtRest()` result. There is no legacy shape
 * and no candidate list: a value is found only if it was written under the active key.
 *
 * Pepper (`NYX_AT_REST_PEPPER`) is required in production for key `p1` and every
 * blind-index HMAC. In dev it falls back to a JWT_SECRET derivation (with a
 * warning) so onboarding does not break. Never write the pepper/keyring to the DB.
 *
 * Honest limit: **blind-index** rotation (`pepperedIdentifier`) is not here.
 * One-way HMAC plus no raw value stored server-side means that column cannot be
 * reindexed without the plaintext from the client (see docs/37 §37.4 P6).
 */

import { createHash, createHmac, randomBytes } from 'node:crypto'
import { env } from '../config.js'
import { getSodium } from '../lib/sodium.js'
import { readCustodySecret, type KeyCustodyProvider } from './keyCustody.js'
// One constant-time string compare for the whole server.
import { safeEqualStrings } from './validate.js'

/** Shape of a value already hashed as SHA-256 hex (the `adminSecretHash` pattern). */
const HEX64_RE = /^[a-f0-9]{64}$/

const SEAL_KEY_INFO_V2 = 'NYX_AT_REST_SEAL_V2'
const NONCE_BYTES = 24
const SEAL_KEY_MAX = 32

/**
 * [docs/43 §43.3.3] Satu format on-disk: `ENC2:<keyId>:<base64url(nonce||ct)>`.
 * There is no prefix-less shape any more (the single-key `NYX_AT_REST_PEPPER` era).
 */
export const AT_REST_ENVELOPE_V2 = 'ENC2'
export const AT_REST_KEYRING_ENV = 'NYX_AT_REST_KEYRING'
export const AT_REST_KEYRING_FILE_ENV = 'NYX_AT_REST_KEYRING_FILE'
/** Key id derived from the pepper — always loaded, and this id is reserved. */
export const PEPPER_SEAL_KEY_ID = 'p1'
const KEY_ID_RE = /^[A-Za-z0-9_-]{1,16}$/
/** AAD mengikat ciphertext ke id kuncinya, bukan ke nama kolom pemanggil. */
const AAD_PREFIX = 'NYX_AT_REST_ENV_V2'

let cachedPepper: string | null = null
let cachedKeyring: AtRestKeyring | null = null
/** Key ids already warned about (prevents log spam on the hot read path). */
const warnedUnknownKeyIds = new Set<string>()

function warnUnknownKeyId (keyId: string): void {
  if (warnedUnknownKeyIds.has(keyId)) return
  warnedUnknownKeyIds.add(keyId)
  console.warn(
    `[atRestSecrets] Ada nilai ter-seal dengan kunci "${keyId}" yang tidak ada di key ring — ` +
      'nilai itu TIDAK bisa dibaca. Tambahkan kunci tersebut ke NYX_AT_REST_KEYRING ' +
      '(tanpa itu nilai hanya bisa dipulihkan dari backup yang ditulis dengan kunci yang sama; docs/10 §10.17).'
  )
}

export interface AtRestSealKey {
  id: string
  /** Kunci AEAD XChaCha20-Poly1305 (32 byte). */
  key: Uint8Array
  /** HMAC key for the per-key deterministic nonce. */
  nonceKey: Buffer
}

export interface AtRestKeyring {
  activeId: string
  keys: Map<string, AtRestSealKey>
  custody: { provider: KeyCustodyProvider; source: string | null }
}

/** The single pepper for all at-rest derivation. */
export function getAtRestPepper(): string {
  if (cachedPepper !== null) return cachedPepper

  const explicit = (process.env.NYX_AT_REST_PEPPER || '').trim()
  if (explicit) {
    cachedPepper = explicit
    return cachedPepper
  }

  if (env.nodeEnv === 'production') {
    throw new Error(
      'NYX_AT_REST_PEPPER wajib diset di production: hash identifier & seal at-rest ' +
      'harus memakai key yang tidak ikut ter-dump (lihat docs/28 §28.5 Tier 0).'
    )
  }

  console.warn(
    '[atRestSecrets] NYX_AT_REST_PEPPER tidak diset — memakai fallback dev turunan ' +
    'JWT_SECRET. Set NYX_AT_REST_PEPPER di .env sebelum production.'
  )
  cachedPepper = `dev-pepper:${env.jwtSecret}`
  return cachedPepper
}

/**
 * Deterministic blind index — same value → same hash (required for a
 * `where: { column: value }` lookup), but not reversible without the pepper.
 */
export function pepperedIdentifier(value: string): string {
  return createHmac('sha256', getAtRestPepper()).update(value).digest('hex')
}

/**
 * [docs/28 §R5] Public shareId prefix. Deliberately different from either hash
 * shape (43 base64url / 64 hex) so the search route can pick the lookup column
 * without guessing, and a new link never carries a blind index.
 */
export const SHARE_ID_PREFIX = 's1_'
export const SHARE_ID_BODY_LENGTH = 43
const SHARE_ID_RE = /^[A-Za-z0-9_-]{43}$/

/** 32 random bytes → `s1_<base64url>` (46 characters). */
export function generateShareId(): string {
  return `${SHARE_ID_PREFIX}${randomBytes(32).toString('base64url')}`
}

export function isShareId(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  return trimmed.startsWith(SHARE_ID_PREFIX) &&
    trimmed.length === SHARE_ID_PREFIX.length + SHARE_ID_BODY_LENGTH &&
    SHARE_ID_RE.test(trimmed.slice(SHARE_ID_PREFIX.length))
}

/**
 * Is `value` shaped like an identifier that may be looked up?
 *
 * Three valid shapes:
 *  - 43 base64url characters = client-computed Argon2id(username);
 *  - 64 hex = a peppered blind index the server has ALREADY issued
 *    (echoed in a profile share link / hash-ID);
 *  - `s1_<43 base64url>` = random shareId (docs/28 §R5) — a lookup against
 *    `User.shareId`, NOT `usernameHash`.
 *
 * [docs/35 Phase 4 — R5] A raw value (any username/email/IP) is NOT valid: if
 * the server mapped a raw value to a row, a dump holder could guess through the
 * live API while the server computes the HMAC. This limit is what closes R5.
 */
export function isSearchableIdentifier(value: string): boolean {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (isShareId(trimmed)) return true
  return (trimmed.length === 43 && /^[A-Za-z0-9_-]+$/.test(trimmed)) || HEX64_RE.test(trimmed.toLowerCase())
}

/**
 * Canonical lookup value for the identifier column — hash shapes ONLY.
 *
 * - 43-char (client hash) → `[HMAC_pepper(value)]` (the only candidate).
 * - 64-hex → `[value]`, because that IS the stored value the server echoed back
 *   (a profile share link). Hashing that hex could never match and would only add
 *   one query.
 *
 * [docs/35 Phase 4 — R5] There is no raw `value` candidate any more. This used to
 * return `[peppered, submitted value]`, so a plaintext username search could
 * match a row holding that value — exactly the oracle this closes. Pre-pepper
 * legacy rows are gone (see `credentialTokenMatches`), so nothing is lost.
 *
 * [docs/28 §R5] Do not call this with a shareId (`s1_…`): the search route
 * branches to the `User.shareId` column first.
 */
export function identifierLookupCandidates(value: string): string[] {
  const trimmed = value.trim()
  if (HEX64_RE.test(trimmed.toLowerCase())) return [trimmed.toLowerCase()]
  return [pepperedIdentifier(trimmed)]
}

/** SHA-256 hex of a client-held token (the `adminSecretHash` pattern). */
export function hashCredentialToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/**
 * Match a client-presented token against the stored value.
 *
 * [2026-10 legacy purge] The stored value MUST be a SHA-256 hash; the plaintext
 * branch (pre-hash rows) is gone — no such row exists in the DB any more.
 */
export function credentialTokenMatches(stored: string | null | undefined, presented: string): boolean {
  if (!stored || !presented) return false
  return safeEqualStrings(stored, hashCredentialToken(presented))
}

/** Key from key-ring material (a secret string, not the pepper). */
function sealKeyFromMaterial(id: string, material: string): AtRestSealKey {
  const seed = Buffer.from(material, 'utf8')
  const key = new Uint8Array(
    createHmac('sha256', seed).update(SEAL_KEY_INFO_V2).digest().subarray(0, SEAL_KEY_MAX)
  )
  const nonceKey = createHmac('sha256', seed).update(`${SEAL_KEY_INFO_V2}:nonce`).digest()
  return { id, key, nonceKey }
}

/**
 * Parse `NYX_AT_REST_KEYRING`:
 * `{"active":"<id>","keys":{"<id>":"<secret material ≥16 chars>"}}`.
 *
 * Id `p1` is reserved for the pepper-derived key — an operator must not
 * overwrite it, because that would make rows written without a key ring
 * unreadable.
 */
function parseKeyring(raw: string): { activeId: string; keys: Map<string, AtRestSealKey> } {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('not valid JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('must be a JSON object {"active","keys"}')
  }

  const obj = parsed as Record<string, unknown>
  const activeId = typeof obj.active === 'string' ? obj.active.trim() : ''
  if (!KEY_ID_RE.test(activeId)) throw new Error('field "active" must be an id of 1–16 chars [A-Za-z0-9_-]')
  if (activeId === PEPPER_SEAL_KEY_ID) throw new Error(`id "${PEPPER_SEAL_KEY_ID}" is reserved for the pepper-derived key`)

  const keysRaw = obj.keys
  if (!keysRaw || typeof keysRaw !== 'object' || Array.isArray(keysRaw)) {
    throw new Error('field "keys" must be an id → material object')
  }

  const keys = new Map<string, AtRestSealKey>()
  for (const [id, material] of Object.entries(keysRaw as Record<string, unknown>)) {
    if (!KEY_ID_RE.test(id)) throw new Error(`key id "${id}" is not valid`)
    if (id === PEPPER_SEAL_KEY_ID) {
      throw new Error(`id "${PEPPER_SEAL_KEY_ID}" is reserved for the pepper-derived key`)
    }
    if (typeof material !== 'string' || material.trim().length < 16) {
      throw new Error(`key material "${id}" must be at least 16 characters`)
    }
    keys.set(id, sealKeyFromMaterial(id, material.trim()))
  }

  if (!keys.has(activeId)) throw new Error(`active key "${activeId}" is missing from "keys"`)
  return { activeId, keys }
}

/**
 * The active key ring. Without one → only key `p1` (pepper-derived), the default
 * path for dev/CI/small prod.
 *
 * A key ring that **exists but is invalid** throws instead of silently falling
 * back to the pepper key: an operator who thinks rotation is active while every
 * write still uses `p1` is an invisible failure. Key `p1` is always loaded so
 * rows from before the ring was installed stay readable.
 */
export function getAtRestKeyring(): AtRestKeyring {
  if (cachedKeyring) return cachedKeyring

  const pepperKey = sealKeyFromMaterial(PEPPER_SEAL_KEY_ID, getAtRestPepper())
  const custody = readCustodySecret({ envVar: AT_REST_KEYRING_ENV, fileVar: AT_REST_KEYRING_FILE_ENV })

  if (!custody.material) {
    cachedKeyring = {
      activeId: PEPPER_SEAL_KEY_ID,
      keys: new Map([[PEPPER_SEAL_KEY_ID, pepperKey]]),
      custody: { provider: 'none', source: null },
    }
    return cachedKeyring
  }

  let parsed: { activeId: string; keys: Map<string, AtRestSealKey> }
  try {
    parsed = parseKeyring(custody.material)
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'UNKNOWN'
    throw new Error(`[atRestSecrets] ${AT_REST_KEYRING_ENV} is not valid: ${reason}`)
  }
  parsed.keys.set(PEPPER_SEAL_KEY_ID, pepperKey)
  cachedKeyring = {
    ...parsed,
    custody: { provider: custody.provider, source: custody.source },
  }
  return cachedKeyring
}

/** Status for `/api/admin/system-status` — key ids and counts, never values. */
export function atRestStatus(): {
  envelope: string
  activeKeyId: string
  keyCount: number
  custody: { provider: KeyCustodyProvider; source: string | null }
} {
  const ring = getAtRestKeyring()
  return {
    envelope: `${AT_REST_ENVELOPE_V2}:<keyId>:<payload>`,
    activeKeyId: ring.activeId,
    keyCount: ring.keys.size, // includes key `p1`, which is always loaded
    custody: ring.custody,
  }
}

/** Deterministic nonce from the plaintext — same value + key → same ciphertext. */
function deterministicNonce(sealKey: AtRestSealKey, plaintext: string): Uint8Array {
  const info = `${SEAL_KEY_INFO_V2}:nonce:${sealKey.id}:`
  const digest = createHmac('sha256', sealKey.nonceKey).update(info).update(plaintext).digest()
  return new Uint8Array(digest.subarray(0, NONCE_BYTES))
}

/** Envelope AAD: binds the ciphertext to the key id that wrote it. */
function envelopeAad(keyId: string): Buffer {
  return Buffer.from(`${AAD_PREFIX}:${keyId}`, 'utf8')
}

/** Body envelope: `base64url(nonce(24)||ciphertext)`. */
async function sealWith(sealKey: AtRestSealKey, plaintext: string): Promise<string> {
  const sodium = await getSodium()
  const nonce = deterministicNonce(sealKey, plaintext)
  const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    plaintext,
    envelopeAad(sealKey.id),
    null,
    nonce,
    sealKey.key
  )
  const combined = new Uint8Array(nonce.length + ciphertext.length)
  combined.set(nonce, 0)
  combined.set(ciphertext, nonce.length)
  return sodium.to_base64(combined, sodium.base64_variants.URLSAFE_NO_PADDING)
}

/**
 * Deterministic seal with the active key — the only write shape.
 *
 * No format branch: the result is ALWAYS `ENC2:<keyId>:<body>`.
 */
export async function sealAtRest(plaintext: string): Promise<string> {
  const ring = getAtRestKeyring()
  const sealKey = ring.keys.get(ring.activeId)
  if (!sealKey) throw new Error(`[atRestSecrets] active key "${ring.activeId}" is missing from the key ring`)
  const body = await sealWith(sealKey, plaintext)
  return `${AT_REST_ENVELOPE_V2}:${sealKey.id}:${body}`
}

/**
 * Key id of a sealed value: `null` when it is not a valid `ENC2:` envelope.
 * A value without a prefix (old format) counts as unreadable, not as a default key.
 */
export function sealedKeyId(sealed: string | null | undefined): string | null {
  if (!sealed) return null
  const parts = sealed.split(':')
  if (parts.length !== 3) return null
  if (parts[0] !== AT_REST_ENVELOPE_V2) return null
  const id = parts[1] ?? ''
  return KEY_ID_RE.test(id) ? id : null
}

/**
 * Open an `ENC2:<keyId>:<body>` value.
 * Returns null for an empty/broken value or an **unknown key** — a missing key id
 * must surface as a failure (null), never as silent plaintext.
 */
export async function openAtRest(sealed: string | null | undefined): Promise<string | null> {
  if (!sealed) return null
  try {
    const keyId = sealedKeyId(sealed)
    if (!keyId) return null
    const sealKey = getAtRestKeyring().keys.get(keyId)
    if (!sealKey) {
      warnUnknownKeyId(keyId)
      return null
    }

    const body = sealed.split(':')[2] ?? ''
    if (!body) return null

    const sodium = await getSodium()
    const raw = sodium.from_base64(body, sodium.base64_variants.URLSAFE_NO_PADDING)
    if (raw.length <= NONCE_BYTES) return null
    const nonce = raw.subarray(0, NONCE_BYTES)
    const ciphertext = raw.subarray(NONCE_BYTES)
    const plaintext = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null,
      ciphertext,
      envelopeAad(keyId),
      nonce,
      sealKey.key
    )
    return sodium.to_string(plaintext)
  } catch {
    return null
  }
}

/**
 * [docs/28 Tier 1.1 — D2] Reader tag for receipts (READ/DELIVERED) in 1:1
 * conversations, which have no client pseudonym.
 *
 * The per-recipient receipt row used to store a **raw userId** here, so a dump
 * reconstructed the "A↔B" edge even though `Message.senderId` was NULLed
 * (sealed sender). The column now holds an opaque tag:
 *   - deterministic per (conversation, user) → idempotent upsert/guard,
 *   - different per conversation → users cannot be correlated across chats,
 *   - not reversible without the pepper → a dump cannot say who."
 */
export function conversationScopedTag(conversationId: string, userId: string): string {
  return pepperedIdentifier(`receipt:${conversationId}:${userId}`)
}

/**
 * [docs/28 Tier 1.5] Device installation anchor tag (`Device.installationTag`).
 *
 * The raw value is random and persists in IndexedDB — so it identifies the same
 * browser across accounts/sessions (and the client hashes it as a query param).
 * The server only needs *comparison* (device binding), so a one-way tag is
 * enough: a dump without the pepper cannot use it to correlate devices.
 * Domain-separated (`install:`) so the tag can never equal another blind index.
 */
export function deviceInstallationTag(raw: string): string {
  return pepperedIdentifier(`install:${raw}`)
}

/** Test only: drop the pepper/key cache so new env values are read. */
export function clearAtRestSecretCacheForTests(): void {
  cachedPepper = null
  cachedKeyring = null
  warnedUnknownKeyIds.clear()
}
