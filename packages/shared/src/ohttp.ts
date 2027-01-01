// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Oblivious HTTP (RFC 9458) wire contract and crypto, shared by the client
 * worker and the gateway.
 *
 * Two suites: DHKEM(P-256) id 0x0010 and X-Wing (X25519 + ML-KEM-768) id 0x647a.
 * KDF HKDF-SHA256, AEAD AES-256-GCM. The classic suite stays as a fallback;
 * hybrid is chosen when the gateway advertises it. X-Wing comes from
 * `@hpke/hybridkem-x-wing`, not from hand-written code, so key config lengths
 * follow each KEM instead of a fixed 65 bytes. Wire format follows RFC 9458
 * §4.1–4.4: hdr(7) ‖ enc ‖ ct, and Binary HTTP (RFC 9292) known-length inside.
 */

import {
  Aes256Gcm,
  CipherSuite,
  DhkemP256HkdfSha256,
  HkdfSha256,
  type KemInterface
} from '@hpke/core'
import { XWing } from '@hpke/hybridkem-x-wing'
import { expand, extract } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'

export const OHTTP_KEY_ID = 0x01
/** Rotation slot: the active key plus the next one (old keys still open). */
export const OHTTP_MAX_KEY_CONFIGS = 4
export const OHTTP_KEM_P256_SHA256 = 0x0010
export const OHTTP_KEM_XWING = 0x647a
export const OHTTP_KDF_SHA256 = 0x0001
export const OHTTP_AEAD_AES256_GCM = 0x0002
/** Media type a new client sends so the gateway advertises the hybrid suite. */
export const OHTTP_XWING_ACCEPT = 'application/ohttp-keys+xwing'
/** Hybrid key id slots; the classic suite uses 1/2, hybrid 3/4. */
export const OHTTP_XWING_KEY_ID = 3
export const OHTTP_XWING_NEXT_KEY_ID = 4
export const OHTTP_XWING_PUBLIC_KEY_BYTES = 1216
export const OHTTP_XWING_PRIVATE_KEY_BYTES = 32
export const OHTTP_XWING_ENC_BYTES = 1120

export const OHTTP_REQUEST_INFO = 'message/bhttp request'
export const OHTTP_RESPONSE_INFO = 'message/bhttp response'
export const OHTTP_GATEWAY_KEY_BYTES = 65 // uncompressed P-256 point
export const OHTTP_PRIVATE_KEY_BYTES = 32
export const OHTTP_ENC_BYTES = 65
export const OHTTP_HEADER_BYTES = 7
export const OHTTP_RESPONSE_NONCE_BYTES = 32 // max(Nk, Nn) for AES-256-GCM
export const OHTTP_MAX_MESSAGE_BYTES = 8 * 1024 * 1024

export class OhttpError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OhttpError'
  }
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

const suites = new Map<number, CipherSuite>()

/** Key/ciphertext sizes per supported KEM. */
export function ohttpKemSizes(kemId: number): {
  publicKey: number
  privateKey: number
  enc: number
} {
  if (kemId === OHTTP_KEM_P256_SHA256) {
    return {
      publicKey: OHTTP_GATEWAY_KEY_BYTES,
      privateKey: OHTTP_PRIVATE_KEY_BYTES,
      enc: OHTTP_ENC_BYTES
    }
  }
  if (kemId === OHTTP_KEM_XWING) {
    return {
      publicKey: OHTTP_XWING_PUBLIC_KEY_BYTES,
      privateKey: OHTTP_XWING_PRIVATE_KEY_BYTES,
      enc: OHTTP_XWING_ENC_BYTES
    }
  }
  throw new OhttpError(`ohttp: unsupported KEM (0x${kemId.toString(16)})`)
}

function ohttpKem(kemId: number): KemInterface {
  if (kemId === OHTTP_KEM_P256_SHA256) return new DhkemP256HkdfSha256()
  if (kemId === OHTTP_KEM_XWING) return new XWing()
  throw new OhttpError(`ohttp: unsupported KEM (0x${kemId.toString(16)})`)
}

/** Suite per KEM, built lazily; safe in both the browser and Node. */
export function ohttpSuite(kemId: number = OHTTP_KEM_P256_SHA256): CipherSuite {
  const existing = suites.get(kemId)
  if (existing) return existing
  const created = new CipherSuite({
    kem: ohttpKem(kemId),
    kdf: new HkdfSha256(),
    aead: new Aes256Gcm()
  })
  suites.set(kemId, created)
  return created
}

/** Encode an integer as a minimal-length QUIC varint. */
export function encodeVarint(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new OhttpError(`varint out of range: ${value}`)
  }
  if (value < 0x40) return Uint8Array.of(value)
  if (value < 0x4000) return Uint8Array.of(0x40 | (value >> 8), value & 0xff)
  // Hard limit: a PIR query can be several MB, so an 8-byte varint is never
  // needed and is rejected instead of encoded half-correct.
  if (value > 0x3fffffff) throw new OhttpError(`varint too large: ${value}`)
  return Uint8Array.of(
    0x80 | (value >> 24),
    (value >> 16) & 0xff,
    (value >> 8) & 0xff,
    value & 0xff
  )
}

export interface VarintResult {
  value: number
  bytesRead: number
}

/** Decode a QUIC varint. Throws on a truncated buffer. */
export function decodeVarint(bytes: Uint8Array, offset = 0): VarintResult {
  if (offset >= bytes.length) throw new OhttpError('varint: buffer exhausted')
  const first = bytes[offset]!
  const length = 1 << (first >> 6) // 1, 2, 4, 8
  if (offset + length > bytes.length) throw new OhttpError('varint: truncated buffer')
  let value = first & 0x3f
  for (let i = 1; i < length; i += 1) value = value * 256 + bytes[offset + i]!
  if (!Number.isSafeInteger(value)) throw new OhttpError('varint: value too large')
  return { value, bytesRead: length }
}

export type OhttpHeader = readonly [name: string, value: string]

export interface OhttpRequest {
  method: string
  scheme: string
  authority: string
  path: string
  headers: OhttpHeader[]
  content: Uint8Array
}

export interface OhttpResponse {
  status: number
  headers: OhttpHeader[]
  content: Uint8Array
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0
  for (const part of parts) total += part.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function encodeLengthPrefixed(value: string | Uint8Array): Uint8Array {
  const bytes = typeof value === 'string' ? textEncoder.encode(value) : value
  return concatBytes(encodeVarint(bytes.length), bytes)
}

function encodeFieldSection(headers: readonly OhttpHeader[]): Uint8Array {
  const parts: Uint8Array[] = []
  for (const [name, value] of headers) {
    const lower = name.toLowerCase()
    if (!lower) throw new OhttpError('bhttp: empty field name')
    parts.push(encodeLengthPrefixed(lower), encodeLengthPrefixed(value))
  }
  return concatBytes(...parts)
}

class Reader {
  private offset = 0

  constructor(private readonly bytes: Uint8Array) {}

  varint(): number {
    const { value, bytesRead } = decodeVarint(this.bytes, this.offset)
    this.offset += bytesRead
    return value
  }

  bytesOf(length: number): Uint8Array {
    if (length < 0 || this.offset + length > this.bytes.length) {
      throw new OhttpError('bhttp: truncated buffer')
    }
    const out = this.bytes.slice(this.offset, this.offset + length)
    this.offset += length
    return out
  }

  string(): string {
    return textDecoder.decode(this.bytesOf(this.varint()))
  }

  get done(): boolean {
    return this.offset >= this.bytes.length
  }

  get position(): number {
    return this.offset
  }
}

function decodeFieldSection(reader: Reader): OhttpHeader[] {
  const length = reader.varint()
  const end = reader.position + length
  const headers: OhttpHeader[] = []
  while (reader.position < end) {
    const name = reader.string()
    const value = reader.string()
    if (!name) throw new OhttpError('bhttp: empty field name')
    headers.push([name, value])
    if (headers.length > 128) throw new OhttpError('bhttp: too many fields')
  }
  if (reader.position !== end) throw new OhttpError('bhttp: inconsistent field section')
  return headers
}

/** Encode a known-length request (framing indicator 0). */
export function encodeBinaryHttpRequest(request: OhttpRequest): Uint8Array {
  const headerSection = encodeFieldSection(request.headers)
  return concatBytes(
    encodeVarint(0),
    encodeLengthPrefixed(request.method),
    encodeLengthPrefixed(request.scheme),
    encodeLengthPrefixed(request.authority),
    encodeLengthPrefixed(request.path),
    encodeVarint(headerSection.length),
    headerSection,
    encodeVarint(request.content.length),
    request.content,
    encodeVarint(0) // empty trailer section
  )
}

export function decodeBinaryHttpRequest(bytes: Uint8Array): OhttpRequest {
  const reader = new Reader(bytes)
  if (reader.varint() !== 0) throw new OhttpError('bhttp: request framing must be 0')
  const method = reader.string()
  const scheme = reader.string()
  const authority = reader.string()
  const path = reader.string()
  const headers = decodeFieldSection(reader)
  const content = reader.bytesOf(reader.varint())
  if (!reader.done) {
    const trailerLength = reader.varint()
    if (trailerLength !== 0) throw new OhttpError('bhttp: trailers not supported')
  }
  if (!method || !scheme || !path) throw new OhttpError('bhttp: incomplete request')
  return { method, scheme, authority, path, headers, content }
}

/** Encode a known-length response (framing indicator 1). */
export function encodeBinaryHttpResponse(response: OhttpResponse): Uint8Array {
  const headerSection = encodeFieldSection(response.headers)
  return concatBytes(
    encodeVarint(1),
    encodeVarint(response.status),
    encodeVarint(headerSection.length),
    headerSection,
    encodeVarint(response.content.length),
    response.content,
    encodeVarint(0)
  )
}

export function decodeBinaryHttpResponse(bytes: Uint8Array): OhttpResponse {
  const reader = new Reader(bytes)
  if (reader.varint() !== 1) throw new OhttpError('bhttp: response framing must be 1')
  const status = reader.varint()
  if (status < 200 || status > 599) throw new OhttpError(`bhttp: invalid status (${status})`)
  const headers = decodeFieldSection(reader)
  const content = reader.bytesOf(reader.varint())
  if (!reader.done) {
    const trailerLength = reader.varint()
    if (trailerLength !== 0) throw new OhttpError('bhttp: trailers not supported')
  }
  return { status, headers, content }
}

export interface OhttpKeyConfig {
  keyId: number
  kemId: number
  kdfId: number
  aeadId: number
  publicKey: Uint8Array
}

/** Encode one key config (RFC 9458 §3.1), not a collection. */
export function encodeOhttpKeyConfig(config: OhttpKeyConfig): Uint8Array {
  const sizes = ohttpKemSizes(config.kemId)
  if (config.publicKey.length !== sizes.publicKey) {
    throw new OhttpError(
      `ohttp: KEM public key 0x${config.kemId.toString(16)} must be ${sizes.publicKey} bytes`
    )
  }
  const out = new Uint8Array(1 + 2 + sizes.publicKey + 2 + 4)
  const view = new DataView(out.buffer)
  out[0] = config.keyId
  view.setUint16(1, config.kemId, false)
  out.set(config.publicKey, 3)
  view.setUint16(3 + sizes.publicKey, 4, false) // symmetric algorithm length
  view.setUint16(3 + sizes.publicKey + 2, config.kdfId, false)
  view.setUint16(3 + sizes.publicKey + 4, config.aeadId, false)
  return out
}

/** Decode one key config, without the collection length prefix. */
export function decodeOhttpKeyConfig(config: Uint8Array): OhttpKeyConfig {
  if (config.length < 3) throw new OhttpError('ohttp: key config is too short')
  const view = new DataView(config.buffer, config.byteOffset, config.byteLength)
  const kemId = view.getUint16(1, false)
  const sizes = ohttpKemSizes(kemId)
  if (config.length < 3 + sizes.publicKey + 6) {
    throw new OhttpError('ohttp: key config is too short')
  }
  const publicKey = config.slice(3, 3 + sizes.publicKey)
  const symLength = view.getUint16(3 + sizes.publicKey, false)
  if (symLength < 4) throw new OhttpError('ohttp: no symmetric algorithm')
  return {
    keyId: config[0]!,
    kemId,
    kdfId: view.getUint16(3 + sizes.publicKey + 2, false),
    aeadId: view.getUint16(3 + sizes.publicKey + 4, false),
    publicKey
  }
}

/**
 * Encode a `application/ohttp-keys` collection (RFC 9458 §3.2). Rotation
 * publishes the active key and the next one: old clients can still open
 * answers, new clients take the highest key id.
 */
export function encodeOhttpKeyConfigCollection(
  input: OhttpKeyConfig | readonly OhttpKeyConfig[]
): Uint8Array {
  const configs = Array.isArray(input) ? input : [input as OhttpKeyConfig]
  if (configs.length === 0) throw new OhttpError('ohttp: collection is empty')
  if (configs.length > OHTTP_MAX_KEY_CONFIGS) {
    throw new OhttpError(`ohttp: at most ${OHTTP_MAX_KEY_CONFIGS} key configs`)
  }
  const ids = new Set<number>()
  const encoded: Uint8Array[] = []
  for (const config of configs) {
    if (ids.has(config.keyId)) throw new OhttpError(`ohttp: key id duplikat (${config.keyId})`)
    ids.add(config.keyId)
    encoded.push(encodeOhttpKeyConfig(config))
  }
  const total = encoded.reduce((sum, bytes) => sum + 2 + bytes.length, 0)
  const out = new Uint8Array(total)
  const view = new DataView(out.buffer)
  let offset = 0
  for (const bytes of encoded) {
    view.setUint16(offset, bytes.length, false)
    offset += 2
    out.set(bytes, offset)
    offset += bytes.length
  }
  return out
}

/** Decode a collection; returns every config (needed for rotation). */
export function decodeOhttpKeyConfigCollection(bytes: Uint8Array): OhttpKeyConfig[] {
  if (bytes.length < 2) throw new OhttpError('ohttp: key collection is too short')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const configs: OhttpKeyConfig[] = []
  let offset = 0
  while (offset < bytes.length) {
    if (offset + 2 > bytes.length) throw new OhttpError('ohttp: truncated config length')
    const length = view.getUint16(offset, false)
    offset += 2
    if (length < 3 || offset + length > bytes.length) {
      throw new OhttpError('ohttp: invalid config length')
    }
    configs.push(decodeOhttpKeyConfig(bytes.slice(offset, offset + length)))
    offset += length
    if (configs.length > OHTTP_MAX_KEY_CONFIGS) {
      throw new OhttpError('ohttp: too many key configs')
    }
  }
  if (configs.length === 0) throw new OhttpError('ohttp: collection is empty')
  return configs
}

/**
 * The client uses the highest key id. It must not pick by wire order: the
 * server decides which key is active, and RFC 9458 defines no priority.
 */
export function selectOhttpKeyConfig(configs: readonly OhttpKeyConfig[]): OhttpKeyConfig {
  if (configs.length === 0) throw new OhttpError('ohttp: collection is empty')
  return configs.reduce((best, item) => (item.keyId > best.keyId ? item : best))
}

export interface OhttpAllowRule {
  method: string
  path: RegExp
}

/**
 * Targets the gateway may forward. Deliberately narrow: the gateway must not
 * become a general HTTP proxy (SSRF). Add an entry only for an endpoint that
 * needs to hide the client IP.
 */
export const OHTTP_DEFAULT_ALLOWLIST: readonly OhttpAllowRule[] = [
  { method: 'GET', path: /^\/api\/users\/search$/ },
  { method: 'GET', path: /^\/api\/keys\/prekey-bundle\/[A-Za-z0-9_-]{1,64}$/ },
  // Two PIR servers: one request touches one server, so the server id is in the
  // path. Manifest and query are split so the query body stays opaque and the
  // manifest can be cached on its own.
  { method: 'GET', path: /^\/api\/pir\/[a-z0-9_-]{1,16}\/manifest$/ },
  { method: 'POST', path: /^\/api\/pir\/[a-z0-9_-]{1,16}\/query$/ },
  // Anonymous group sync: the token is in the body, with no cookie or JWT.
  { method: 'POST', path: /^\/api\/groups\/sync$/ },
  // Anonymous offline invite bootstrap claim: device-key tag + proof, no account.
  { method: 'POST', path: /^\/api\/groups\/invites\/claim$/ },
  // Opaque sealed-sender mailbox: tags/handles in the body, no conversation
  // id or account credential. These are the sealed routes; the gateway must
  // not forward the relay's stable IP-derived client tag to the API.
  { method: 'POST', path: /^\/api\/mailbox\/post$/ },
  { method: 'POST', path: /^\/api\/mailbox\/pull$/ },
  { method: 'POST', path: /^\/api\/mailbox\/grant$/ },
  { method: 'POST', path: /^\/api\/mailbox\/credential$/ },
  { method: 'POST', path: /^\/api\/mailbox\/push$/ },
  // KT proof for one contact. The username hash moved into the body so server
  // and edge never see "account X looks up contact Y".
  { method: 'POST', path: /^\/api\/keys\/kt\/search$/ },
  // Presence and typing are token-scoped and carry no account credential. A poll
  // may be held for a few seconds; the relay timeout is above the server's 8 s
  // hold. GET returns the local tag -> userId map once.
  { method: 'GET', path: /^\/api\/presence\/[A-Za-z0-9_-]{1,64}$/ },
  { method: 'POST', path: /^\/api\/presence\/[A-Za-z0-9_-]{1,64}\/poll$/ },
  { method: 'POST', path: /^\/api\/presence\/[A-Za-z0-9_-]{1,64}\/typing$/ },
  { method: 'POST', path: /^\/api\/presence\/[A-Za-z0-9_-]{1,64}\/away$/ },
  { method: 'GET', path: /^\/api\/conversations\/[A-Za-z0-9_-]{1,64}\/metadata$/ }
]

// Preview fetches go to the dedicated egress gateway, never the API gateway.
export const OHTTP_PREVIEW_ALLOWLIST: readonly OhttpAllowRule[] = [
  { method: 'POST', path: /^\/api\/previews$/ },
  { method: 'POST', path: /^\/api\/previews\/image$/ }
]

/**
 * Body limits for POST targets in the allowlist. The envelope itself allows up
 * to 8 MB; these limits keep a "small" target from becoming an upload path
 * disguised as a sync.
 */
export const OHTTP_SYNC_MAX_BODY_BYTES = 64 * 1024
export const OHTTP_KT_SEARCH_MAX_BODY_BYTES = 4 * 1024
export const OHTTP_PRESENCE_MAX_BODY_BYTES = 8 * 1024
// Match the Express JSON limit so large group sends are not cut off by the gateway.
export const OHTTP_MESSAGE_MAX_BODY_BYTES = 1024 * 1024
export const OHTTP_RECEIPT_MAX_BODY_BYTES = 32 * 1024
export const OHTTP_SMALL_MAX_BODY_BYTES = 8 * 1024
export const OHTTP_MAILBOX_POST_MAX_BODY_BYTES = 1024 * 1024
export const OHTTP_MAILBOX_PULL_MAX_BODY_BYTES = 64 * 1024
export const OHTTP_MAILBOX_CREDENTIAL_MAX_BODY_BYTES = 8 * 1024
export const OHTTP_INVITE_CLAIM_MAX_BODY_BYTES = 16 * 1024
// Covers a maximum-length 4096-char URL plus JSON body overhead.
export const OHTTP_PREVIEW_MAX_BODY_BYTES = 16 * 1024
export const OHTTP_SEALED_PATHS = [
  '/api/groups/invites/claim',
  '/api/mailbox/post',
  '/api/mailbox/pull',
  '/api/mailbox/grant',
  '/api/mailbox/credential',
  '/api/mailbox/push'
] as const

export function isOhttpSealedPath(path: string): boolean {
  const pathname = path.split('?')[0] ?? ''
  return (OHTTP_SEALED_PATHS as readonly string[]).includes(pathname)
}

/** Paths with a body limit of their own. */
export function ohttpBodyLimitFor(path: string): number | null {
  const pathname = path.split('?')[0] ?? ''
  if (pathname === '/api/groups/sync') return OHTTP_SYNC_MAX_BODY_BYTES
  if (pathname === '/api/groups/invites/claim') return OHTTP_INVITE_CLAIM_MAX_BODY_BYTES
  if (pathname === '/api/keys/kt/search') return OHTTP_KT_SEARCH_MAX_BODY_BYTES
  if (/^\/api\/presence\/[A-Za-z0-9_-]{1,64}\/(?:poll|typing|away)$/.test(pathname)) {
    return OHTTP_PRESENCE_MAX_BODY_BYTES
  }
  if (pathname === '/api/previews' || pathname === '/api/previews/image') {
    return OHTTP_PREVIEW_MAX_BODY_BYTES
  }
  if (pathname === '/api/mailbox/post') return OHTTP_MAILBOX_POST_MAX_BODY_BYTES
  if (pathname === '/api/mailbox/pull') return OHTTP_MAILBOX_PULL_MAX_BODY_BYTES
  if (
    pathname === '/api/mailbox/grant' ||
    pathname === '/api/mailbox/credential' ||
    pathname === '/api/mailbox/push'
  ) {
    return OHTTP_MAILBOX_CREDENTIAL_MAX_BODY_BYTES
  }
  return null
}

export function isOhttpTargetAllowed(
  method: string,
  path: string,
  rules: readonly OhttpAllowRule[] = OHTTP_DEFAULT_ALLOWLIST
): boolean {
  const upper = method.toUpperCase()
  // A Binary HTTP `path` carries the query string; rules match the pathname so
  // a legal `?q=...` target is not rejected.
  const pathname = path.split('?')[0] ?? ''
  return rules.some((rule) => rule.method === upper && rule.path.test(pathname))
}

/** Hop-by-hop and identity headers the gateway must not forward. */
const FORBIDDEN_FORWARD_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'upgrade',
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'cf-connecting-ip',
  'true-client-ip'
])

/** Drop forbidden headers before forwarding (gateway). */
export function sanitizeOhttpForwardHeaders(headers: readonly OhttpHeader[]): OhttpHeader[] {
  return headers.filter(([name]) => !FORBIDDEN_FORWARD_HEADERS.has(name.toLowerCase()))
}

function buildRequestInfo(config: OhttpKeyConfig): Uint8Array {
  return concatBytes(
    textEncoder.encode(OHTTP_REQUEST_INFO),
    Uint8Array.of(0),
    Uint8Array.of(config.keyId),
    Uint8Array.of((config.kemId >> 8) & 0xff, config.kemId & 0xff),
    Uint8Array.of((config.kdfId >> 8) & 0xff, config.kdfId & 0xff),
    Uint8Array.of((config.aeadId >> 8) & 0xff, config.aeadId & 0xff)
  )
}

/** Copy into a fresh ArrayBuffer; WebCrypto rejects ArrayBufferLike. */
function copyBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(bytes.length)
  out.set(bytes)
  return out
}

async function aesGcmSeal(
  keyBytes: Uint8Array,
  nonce: Uint8Array,
  plaintext: Uint8Array
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', copyBytes(keyBytes), 'AES-GCM', false, [
    'encrypt'
  ])
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: copyBytes(nonce), tagLength: 128 },
    key,
    copyBytes(plaintext)
  )
  return new Uint8Array(sealed)
}

async function aesGcmOpen(
  keyBytes: Uint8Array,
  nonce: Uint8Array,
  ciphertext: Uint8Array
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', copyBytes(keyBytes), 'AES-GCM', false, [
    'decrypt'
  ])
  const opened = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: copyBytes(nonce), tagLength: 128 },
    key,
    copyBytes(ciphertext)
  )
  return new Uint8Array(opened)
}

async function deriveResponseKeys(
  context: {
    export: (
      context: ArrayBufferView<ArrayBufferLike> | ArrayBufferLike,
      length: number
    ) => Promise<ArrayBuffer>
  },
  enc: Uint8Array,
  responseNonce: Uint8Array
): Promise<{ key: Uint8Array; nonce: Uint8Array }> {
  const secret = new Uint8Array(
    await context.export(copyBytes(textEncoder.encode(OHTTP_RESPONSE_INFO)), 32)
  )
  const prk = extract(sha256, secret, concatBytes(enc, responseNonce))
  const key = expand(sha256, prk, textEncoder.encode('key'), 32)
  const nonce = expand(sha256, prk, textEncoder.encode('nonce'), 12)
  return { key, nonce }
}

export interface OhttpClientSealedRequest {
  /** Body of `message/ohttp-req`, sent to the relay. */
  body: Uint8Array
  /** Open `message/ohttp-res` into an HTTP response. */
  openResponse: (encapsulatedResponse: Uint8Array) => Promise<OhttpResponse>
}

/** Generate a gateway keypair (P-256 or X-Wing). Provisioning only, not runtime. */
export async function generateOhttpKeyPair(
  kemId: number = OHTTP_KEM_P256_SHA256
): Promise<{ privateKey: Uint8Array; publicKey: Uint8Array }> {
  const kem = ohttpKem(kemId)
  const keyPair = await kem.generateKeyPair()
  return {
    privateKey: new Uint8Array(await kem.serializePrivateKey(keyPair.privateKey)),
    publicKey: new Uint8Array(await kem.serializePublicKey(keyPair.publicKey))
  }
}

/**
 * Prove the private and public key match. Runs at boot when the gateway is
 * enabled: a mismatched key must fail hard, not answer garbage to every client.
 */
export async function assertOhttpKeyPair(
  privateKey: Uint8Array,
  publicKey: Uint8Array,
  kemId: number = OHTTP_KEM_P256_SHA256
): Promise<void> {
  const probe = await encapsulateOhttpRequest(
    {
      keyId: OHTTP_KEY_ID,
      kemId,
      kdfId: OHTTP_KDF_SHA256,
      aeadId: OHTTP_AEAD_AES256_GCM,
      publicKey
    },
    {
      method: 'GET',
      scheme: 'https',
      authority: 'localhost',
      path: '/',
      headers: [],
      content: new Uint8Array()
    }
  )
  await decapsulateOhttpRequest({
    keyId: OHTTP_KEY_ID,
    privateKey,
    encapsulatedRequest: probe.body
  })
}

/** Client: wrap a Binary HTTP request in HPKE (RFC 9458 §4.3). */
export async function encapsulateOhttpRequest(
  config: OhttpKeyConfig,
  request: OhttpRequest
): Promise<OhttpClientSealedRequest> {
  return encapsulateOhttpRequestInternal(config, request)
}

/**
 * Cross-implementation vectors only: X-Wing takes a deterministic 64-byte
 * `ekm`, and such an envelope is not semantically secure. Deliberately separate
 * from `encapsulateOhttpRequest`; never call it at runtime.
 */
export async function encapsulateOhttpRequestWithRandomness(
  config: OhttpKeyConfig,
  request: OhttpRequest,
  encapsulationRandomness: Uint8Array
): Promise<OhttpClientSealedRequest> {
  return encapsulateOhttpRequestInternal(config, request, encapsulationRandomness)
}

async function encapsulateOhttpRequestInternal(
  config: OhttpKeyConfig,
  request: OhttpRequest,
  encapsulationRandomness?: Uint8Array
): Promise<OhttpClientSealedRequest> {
  const sizes = ohttpKemSizes(config.kemId)
  if (config.publicKey.length !== sizes.publicKey) {
    throw new OhttpError('ohttp: invalid gateway public key')
  }
  const cs = ohttpSuite(config.kemId)
  const kem = ohttpKem(config.kemId)
  const recipientPublicKey = await kem.deserializePublicKey(config.publicKey)
  const randomness = encapsulationRandomness
  if (randomness) {
    if (config.kemId !== OHTTP_KEM_XWING || randomness.length !== 64) {
      throw new OhttpError('ohttp: encapsulationRandomness is only for X-Wing (64 bytes)')
    }
  }
  const senderParams = {
    recipientPublicKey,
    info: buildRequestInfo(config),
    ...(randomness ? { ekm: copyBytes(randomness) } : {})
  }
  // `ekm` is an X-Wing parameter, not a standard SenderContextParams field;
  // @hpke/core passes it to Kem.encap, which checks the 64-byte length.
  const context = await cs.createSenderContext(
    senderParams as Parameters<typeof cs.createSenderContext>[0] & { ekm?: Uint8Array }
  )

  const plaintext = encodeBinaryHttpRequest(request)
  const ciphertext = new Uint8Array(await context.seal(plaintext))
  const header = concatBytes(
    Uint8Array.of(config.keyId),
    Uint8Array.of((config.kemId >> 8) & 0xff, config.kemId & 0xff),
    Uint8Array.of((config.kdfId >> 8) & 0xff, config.kdfId & 0xff),
    Uint8Array.of((config.aeadId >> 8) & 0xff, config.aeadId & 0xff)
  )
  const enc = new Uint8Array(context.enc)
  if (enc.length !== sizes.enc) throw new OhttpError('ohttp: invalid KEM enc length')
  const body = concatBytes(header, enc, ciphertext)
  if (body.length > OHTTP_MAX_MESSAGE_BYTES) throw new OhttpError('ohttp: request too large')

  return {
    body,
    openResponse: async (encapsulatedResponse) => {
      if (encapsulatedResponse.length < OHTTP_RESPONSE_NONCE_BYTES + 16) {
        throw new OhttpError('ohttp: truncated response')
      }
      const responseNonce = encapsulatedResponse.slice(0, OHTTP_RESPONSE_NONCE_BYTES)
      const ct = encapsulatedResponse.slice(OHTTP_RESPONSE_NONCE_BYTES)
      try {
        const { key, nonce } = await deriveResponseKeys(context, enc, responseNonce)
        const opened = await aesGcmOpen(key, nonce, ct)
        return decodeBinaryHttpResponse(opened)
      } catch {
        throw new OhttpError('ohttp: response decryption failed')
      }
    }
  }
}

export interface OhttpGatewaySealedRequest {
  request: OhttpRequest
  /** Wrap a Binary HTTP response into `message/ohttp-res` (§4.4). */
  sealResponse: (response: OhttpResponse) => Promise<Uint8Array>
}

/** Gateway: open an Encapsulated Request (RFC 9458 §4.3). */
export async function decapsulateOhttpRequest(input: {
  keyId: number
  privateKey: Uint8Array
  encapsulatedRequest: Uint8Array
}): Promise<OhttpGatewaySealedRequest> {
  const bytes = input.encapsulatedRequest
  if (bytes.length < OHTTP_HEADER_BYTES + 16) {
    throw new OhttpError('ohttp: truncated encapsulated request')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const keyId = bytes[0]!
  if (keyId !== input.keyId) throw new OhttpError('ohttp: unknown key id')
  const kemId = view.getUint16(1, false)
  const kdfId = view.getUint16(3, false)
  const aeadId = view.getUint16(5, false)
  if (kdfId !== OHTTP_KDF_SHA256 || aeadId !== OHTTP_AEAD_AES256_GCM) {
    throw new OhttpError('ohttp: unsupported HPKE parameters')
  }
  const sizes = ohttpKemSizes(kemId)
  if (bytes.length < OHTTP_HEADER_BYTES + sizes.enc + 16) {
    throw new OhttpError('ohttp: truncated encapsulated request')
  }
  if (input.privateKey.length !== sizes.privateKey) {
    throw new OhttpError('ohttp: invalid gateway private key')
  }
  const header = bytes.slice(0, OHTTP_HEADER_BYTES)
  const enc = bytes.slice(OHTTP_HEADER_BYTES, OHTTP_HEADER_BYTES + sizes.enc)
  const ciphertext = bytes.slice(OHTTP_HEADER_BYTES + sizes.enc)
  const info = concatBytes(textEncoder.encode(OHTTP_REQUEST_INFO), Uint8Array.of(0), header)
  const cs = ohttpSuite(kemId)
  const kem = ohttpKem(kemId)
  let context
  let plaintext: Uint8Array
  try {
    const recipientKey = await kem.deserializePrivateKey(input.privateKey)
    context = await cs.createRecipientContext({ recipientKey, enc, info })
    plaintext = new Uint8Array(await context.open(ciphertext))
  } catch {
    // One public error class only; never leak HPKE detail to the caller.
    throw new OhttpError('ohttp: request decryption failed')
  }
  const request = decodeBinaryHttpRequest(plaintext)

  return {
    request,
    sealResponse: async (response) => {
      const responseNonce = crypto.getRandomValues(new Uint8Array(OHTTP_RESPONSE_NONCE_BYTES))
      const { key, nonce } = await deriveResponseKeys(context, enc, responseNonce)
      const ct = await aesGcmSeal(key, nonce, encodeBinaryHttpResponse(response))
      return concatBytes(responseNonce, ct)
    }
  }
}
