// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { createHash, createHmac, randomBytes } from 'node:crypto'
import { env } from '../config.js'
import { getSodium } from '../lib/sodium.js'
import { readCustodySecret, type KeyCustodyProvider } from './keyCustody.js'
import { safeEqualStrings } from './validate.js'

/**
 * At-rest secrets in one place: a database dump alone must not be enough
 * (docs/28 Tier 0, docs/43 §43.3.3).
 *
 * 1. `pepperedIdentifier()` — HMAC(pepper, value) for values that only need to be
 *    compared (username blind index, IP, device fingerprint). Their input has low
 *    entropy, so an unkeyed hash can be enumerated; the pepper lives in env.
 * 2. `hashCredentialToken()` — SHA-256 of a random client-held token, so the raw
 *    token never persists server-side.
 * 3. `sealAtRest()` — deterministic AEAD for values the server must read back.
 *    One on-disk shape only: `ENC2:<keyId>:<base64url(nonce||ct)>` with AAD
 *    `NYX_AT_REST_ENV_V2:<keyId>`; no prefix-less legacy form.
 *
 * The nonce is deterministic, so same value + same key gives the same ciphertext
 * and a lookup needs no candidate list. Blind-index HMACs are one-way and cannot
 * be rotated server-side (docs/37 §37.4 P6).
 */

const HEX64_RE = /^[a-f0-9]{64}$/

const SEAL_KEY_INFO_V2 = 'NYX_AT_REST_SEAL_V2'
const NONCE_BYTES = 24
const SEAL_KEY_MAX = 32

export const AT_REST_ENVELOPE_V2 = 'ENC2'
export const AT_REST_KEYRING_ENV = 'NYX_AT_REST_KEYRING'
export const AT_REST_KEYRING_FILE_ENV = 'NYX_AT_REST_KEYRING_FILE'
export const PEPPER_SEAL_KEY_ID = 'p1'
const KEY_ID_RE = /^[A-Za-z0-9_-]{1,16}$/
const AAD_PREFIX = 'NYX_AT_REST_ENV_V2'

let cachedPepper: string | null = null
let cachedKeyring: AtRestKeyring | null = null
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
  key: Uint8Array
  nonceKey: Buffer
}

export interface AtRestKeyring {
  activeId: string
  keys: Map<string, AtRestSealKey>
  custody: { provider: KeyCustodyProvider; source: string | null }
}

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

export function pepperedIdentifier(value: string): string {
  return createHmac('sha256', getAtRestPepper()).update(value).digest('hex')
}

export const SHARE_ID_PREFIX = 's1_'
export const SHARE_ID_BODY_LENGTH = 43
const SHARE_ID_RE = /^[A-Za-z0-9_-]{43}$/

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

export function isSearchableIdentifier(value: string): boolean {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (isShareId(trimmed)) return true
  return (trimmed.length === 43 && /^[A-Za-z0-9_-]+$/.test(trimmed)) || HEX64_RE.test(trimmed.toLowerCase())
}

export function identifierLookupCandidates(value: string): string[] {
  const trimmed = value.trim()
  if (HEX64_RE.test(trimmed.toLowerCase())) return [trimmed.toLowerCase()]
  return [pepperedIdentifier(trimmed)]
}

export function hashCredentialToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function credentialTokenMatches(stored: string | null | undefined, presented: string): boolean {
  if (!stored || !presented) return false
  return safeEqualStrings(stored, hashCredentialToken(presented))
}

function sealKeyFromMaterial(id: string, material: string): AtRestSealKey {
  const seed = Buffer.from(material, 'utf8')
  const key = new Uint8Array(
    createHmac('sha256', seed).update(SEAL_KEY_INFO_V2).digest().subarray(0, SEAL_KEY_MAX)
  )
  const nonceKey = createHmac('sha256', seed).update(`${SEAL_KEY_INFO_V2}:nonce`).digest()
  return { id, key, nonceKey }
}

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
    keyCount: ring.keys.size,
    custody: ring.custody,
  }
}

function deterministicNonce(sealKey: AtRestSealKey, plaintext: string): Uint8Array {
  const info = `${SEAL_KEY_INFO_V2}:nonce:${sealKey.id}:`
  const digest = createHmac('sha256', sealKey.nonceKey).update(info).update(plaintext).digest()
  return new Uint8Array(digest.subarray(0, NONCE_BYTES))
}

function envelopeAad(keyId: string): Buffer {
  return Buffer.from(`${AAD_PREFIX}:${keyId}`, 'utf8')
}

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

export async function sealAtRest(plaintext: string): Promise<string> {
  const ring = getAtRestKeyring()
  const sealKey = ring.keys.get(ring.activeId)
  if (!sealKey) throw new Error(`[atRestSecrets] active key "${ring.activeId}" is missing from the key ring`)
  const body = await sealWith(sealKey, plaintext)
  return `${AT_REST_ENVELOPE_V2}:${sealKey.id}:${body}`
}

export function sealedKeyId(sealed: string | null | undefined): string | null {
  if (!sealed) return null
  const parts = sealed.split(':')
  if (parts.length !== 3) return null
  if (parts[0] !== AT_REST_ENVELOPE_V2) return null
  const id = parts[1] ?? ''
  return KEY_ID_RE.test(id) ? id : null
}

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

export function conversationScopedTag(conversationId: string, userId: string): string {
  return pepperedIdentifier(`receipt:${conversationId}:${userId}`)
}

export function deviceInstallationTag(raw: string): string {
  return pepperedIdentifier(`install:${raw}`)
}

export function clearAtRestSecretCacheForTests(): void {
  cachedPepper = null
  cachedKeyring = null
  warnedUnknownKeyIds.clear()
}