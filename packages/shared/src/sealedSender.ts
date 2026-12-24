// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * NYX-SS1 sealed-sender envelope v1 (docs/45 Phase 8, contract 8A).
 *
 * Outer binary layout (big-endian):
 *   [magic "NYS1" 4][version 1][kind 1][handle 32][bucket u64][sealedLen u32]
 *   [sealed = pq_box_seal_v2 envelope]
 *
 * The inner canonical JSON is sealed with `pq_box_seal_v2` and carries the
 * sender account id, X-Wing/ML-DSA public keys, E2EE content, optional group
 * envelope and an ML-DSA-65 signature over kind, conversation id, recipient
 * handle, content and bucket. The server only sees the outer header and bytes.
 */

import { blake2b } from '@noble/hashes/blake2.js'
import {
  ML_DSA_65_PUBLIC_KEY_BYTES,
  ML_DSA_65_SECRET_KEY_BYTES,
  ML_DSA_65_SIGNATURE_BYTES,
  XWING_PUBLIC_KEY_BYTES
} from './cryptoSuite.js'
import { mlDsaSign, mlDsaVerify } from './mlDsa.js'
import { isPqSealV2 } from './pqSeal.js'

export const SEALED_SENDER_MAGIC = 0x4e595331
export const SEALED_SENDER_VERSION = 1
export const SEALED_SENDER_RECIPIENT_HANDLE_BYTES = 32
export const SEALED_SENDER_HEADER_BYTES = 50
export const SEALED_SENDER_MAX_BYTES = 128 * 1024
export const SEALED_SENDER_CONTROL_MAX_BYTES = 32 * 1024
export const SEALED_SENDER_BUCKET_MS = 15 * 60 * 1000
export const SEALED_SENDER_ASSERTION_DOMAIN = 'NYX-SS1-SENDER-ASSERTION-V1'

export const SEALED_SENDER_KINDS = [
  'MESSAGE',
  'KEY_REQUEST',
  'KEY_ENVELOPE',
  'META',
  'COVER',
  'RECEIPT',
  'VIEW_ONCE'
] as const

export type SealedSenderKind = (typeof SEALED_SENDER_KINDS)[number]

const KIND_CODES: Record<SealedSenderKind, number> = {
  MESSAGE: 1,
  KEY_REQUEST: 2,
  KEY_ENVELOPE: 3,
  META: 4,
  COVER: 5,
  RECEIPT: 6,
  VIEW_ONCE: 7
}
const KIND_BY_CODE = new Map<number, SealedSenderKind>(
  SEALED_SENDER_KINDS.map((kind) => [KIND_CODES[kind], kind])
)

export type SealedSenderErrorCode =
  | 'SEALED_SENDER_UNSUPPORTED_VERSION'
  | 'SEALED_SENDER_MALFORMED'
  | 'SEALED_SENDER_OVERSIZED'
  | 'SEALED_SENDER_WRONG_RECIPIENT'
  | 'SEALED_SENDER_BAD_BUCKET'
  | 'SEALED_SENDER_BUCKET_EXPIRED'
  | 'SEALED_SENDER_REPLAY'
  | 'SEALED_SENDER_SIGNATURE_INVALID'
  | 'SEALED_SENDER_UNVERIFIED'

export class SealedSenderError extends Error {
  constructor(
    readonly code: SealedSenderErrorCode,
    message: string
  ) {
    super(`${code}: ${message}`)
    this.name = 'SealedSenderError'
  }
}

function malformed(message: string): never {
  throw new SealedSenderError('SEALED_SENDER_MALFORMED', message)
}

function oversized(message: string): never {
  throw new SealedSenderError('SEALED_SENDER_OVERSIZED', message)
}

const B64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

export function sealedSenderBytesToBase64Url(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!
    const has1 = i + 1 < bytes.length
    const has2 = i + 2 < bytes.length
    const b1 = has1 ? bytes[i + 1]! : 0
    const b2 = has2 ? bytes[i + 2]! : 0
    out += B64URL_ALPHABET.charAt(b0 >> 2)
    out += B64URL_ALPHABET.charAt(((b0 & 3) << 4) | (b1 >> 4))
    if (has1) out += B64URL_ALPHABET.charAt(((b1 & 15) << 2) | (b2 >> 6))
    if (has2) out += B64URL_ALPHABET.charAt(b2 & 63)
  }
  return out
}

export function sealedSenderBase64UrlToBytes(value: string): Uint8Array {
  if (typeof value !== 'string' || value.length % 4 === 1 || !/^[A-Za-z0-9_-]*$/.test(value)) {
    malformed('invalid base64url value')
  }
  const out = new Uint8Array(Math.floor((value.length * 3) / 4))
  let buffer = 0
  let bits = 0
  let offset = 0
  for (const char of value) {
    const index = B64URL_ALPHABET.indexOf(char)
    if (index < 0) malformed('invalid base64url character')
    buffer = (buffer << 6) | index
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out[offset++] = (buffer >> bits) & 0xff
      buffer &= (1 << bits) - 1
    }
  }
  if (bits > 0 && buffer !== 0) malformed('non-zero base64url padding bits')
  return out.slice(0, offset)
}

function decodeBase64UrlField(value: unknown, name: string): Uint8Array {
  if (typeof value !== 'string' || value.length === 0) malformed(`${name} must be base64url`)
  try {
    return sealedSenderBase64UrlToBytes(value)
  } catch (error) {
    if (error instanceof SealedSenderError) malformed(`${name} is not base64url`)
    throw error
  }
}

export function decodeSealedSenderHandle(handle: string | Uint8Array): Uint8Array {
  if (typeof handle === 'string') {
    const bytes = sealedSenderBase64UrlToBytes(handle)
    if (
      bytes.length !== SEALED_SENDER_RECIPIENT_HANDLE_BYTES ||
      sealedSenderBytesToBase64Url(bytes) !== handle
    ) {
      malformed('recipient handle must be 32 bytes of canonical base64url')
    }
    return bytes
  }
  if (!isUint8Array(handle) || handle.length !== SEALED_SENDER_RECIPIENT_HANDLE_BYTES) {
    malformed('recipient handle must be 32 bytes')
  }
  return handle
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isUint8Array(value: unknown): value is Uint8Array {
  return (
    value instanceof Uint8Array ||
    (ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Uint8Array]')
  )
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function assertSafeBucket(bucket: number): void {
  if (!Number.isSafeInteger(bucket) || bucket < 0) {
    throw new SealedSenderError('SEALED_SENDER_BAD_BUCKET', 'bucket is outside u64 safe range')
  }
}

function writeU64(view: DataView, offset: number, value: number): void {
  const high = Math.floor(value / 0x100000000)
  const low = value >>> 0
  view.setUint32(offset, high, false)
  view.setUint32(offset + 4, low, false)
}

function readU64(view: DataView, offset: number): number {
  const high = view.getUint32(offset, false)
  const low = view.getUint32(offset + 4, false)
  const value = high * 0x100000000 + low
  if (!Number.isSafeInteger(value)) malformed('bucket exceeds safe integer range')
  return value
}

export function sealedSenderKindCode(kind: SealedSenderKind): number {
  const code = KIND_CODES[kind]
  if (!code) malformed(`unknown kind ${String(kind)}`)
  return code
}

export function sealedSenderMaxBytesForKind(kind: SealedSenderKind): number {
  return kind === 'MESSAGE' ? SEALED_SENDER_MAX_BYTES : SEALED_SENDER_CONTROL_MAX_BYTES
}

export function sealedSenderBucket(nowMs: number = Date.now()): number {
  if (!Number.isFinite(nowMs) || nowMs < 0) {
    throw new SealedSenderError('SEALED_SENDER_BAD_BUCKET', 'now is invalid')
  }
  return Math.floor(nowMs / SEALED_SENDER_BUCKET_MS)
}

/** Current bucket for posting; pulls may accept up to two older buckets. */
export function isCurrentSealedSenderBucket(bucket: number, nowMs: number = Date.now()): boolean {
  return bucket === sealedSenderBucket(nowMs)
}

export function assertSealedSenderBucketFresh(bucket: number, nowMs: number = Date.now()): void {
  assertSafeBucket(bucket)
  const current = sealedSenderBucket(nowMs)
  if (bucket > current) {
    throw new SealedSenderError('SEALED_SENDER_BAD_BUCKET', 'bucket is in the future')
  }
  if (current - bucket > 2) {
    throw new SealedSenderError('SEALED_SENDER_BUCKET_EXPIRED', 'bucket is older than two buckets')
  }
}

export interface SealedSenderEnvelope {
  version: 1
  kind: SealedSenderKind
  recipientHandle: Uint8Array
  bucket: number
  sealed: Uint8Array
}

export interface SealedSenderInnerFields {
  senderUserId: string
  senderDeviceKey: Uint8Array
  senderSigningKeyV2: Uint8Array
  senderUsernameHash?: string
  conversationId: string
  content: string
  groupEnvelope?: string
}

export interface SealedSenderInnerPayload extends SealedSenderInnerFields {
  version: 1
  signature: Uint8Array
}

export interface SealedSenderAssertionInput {
  kind: SealedSenderKind
  conversationId: string
  recipientHandle: Uint8Array | string
  content: string
  bucket: number
}

function assertInnerFields(fields: SealedSenderInnerFields): void {
  if (!isNonEmptyString(fields.senderUserId)) malformed('senderUserId is empty')
  if (!isNonEmptyString(fields.conversationId)) malformed('conversationId is empty')
  if (typeof fields.content !== 'string' || fields.content.length === 0) {
    malformed('content is empty')
  }
  if (
    !isUint8Array(fields.senderDeviceKey) ||
    fields.senderDeviceKey.length !== XWING_PUBLIC_KEY_BYTES
  ) {
    malformed('senderDeviceKey must be an X-Wing public key')
  }
  if (
    !isUint8Array(fields.senderSigningKeyV2) ||
    fields.senderSigningKeyV2.length !== ML_DSA_65_PUBLIC_KEY_BYTES
  ) {
    malformed('senderSigningKeyV2 must be an ML-DSA-65 public key')
  }
  if (fields.senderUsernameHash !== undefined) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(fields.senderUsernameHash)) {
      malformed('senderUsernameHash must be base64url of 32 bytes')
    }
  }
  if (fields.groupEnvelope !== undefined) {
    if (!isNonEmptyString(fields.groupEnvelope)) malformed('groupEnvelope is empty')
    decodeBase64UrlField(fields.groupEnvelope, 'groupEnvelope')
  }
}

/** Canonical inner JSON with a fixed key order (the bytes that get PQ-sealed). */
export function packSealedSenderInner(payload: SealedSenderInnerPayload): Uint8Array {
  if (payload.version !== 1) {
    throw new SealedSenderError(
      'SEALED_SENDER_UNSUPPORTED_VERSION',
      `unsupported inner version ${String(payload.version)}`
    )
  }
  assertInnerFields(payload)
  if (!isUint8Array(payload.signature) || payload.signature.length !== ML_DSA_65_SIGNATURE_BYTES) {
    malformed('signature must be an ML-DSA-65 signature')
  }
  const object = {
    v: 1,
    senderUserId: payload.senderUserId,
    senderDeviceKey: sealedSenderBytesToBase64Url(payload.senderDeviceKey),
    senderSigningKeyV2: sealedSenderBytesToBase64Url(payload.senderSigningKeyV2),
    ...(payload.senderUsernameHash ? { senderUsernameHash: payload.senderUsernameHash } : {}),
    conversationId: payload.conversationId,
    content: payload.content,
    ...(payload.groupEnvelope ? { groupEnvelope: payload.groupEnvelope } : {}),
    sig: sealedSenderBytesToBase64Url(payload.signature)
  }
  const bytes = new TextEncoder().encode(JSON.stringify(object))
  if (bytes.length > SEALED_SENDER_MAX_BYTES) oversized('inner payload exceeds 128 KiB')
  return bytes
}

const INNER_KEYS = new Set([
  'v',
  'senderUserId',
  'senderDeviceKey',
  'senderSigningKeyV2',
  'senderUsernameHash',
  'conversationId',
  'content',
  'groupEnvelope',
  'sig'
])

export function parseSealedSenderInner(bytes: Uint8Array): SealedSenderInnerPayload {
  if (!isUint8Array(bytes)) malformed('inner payload must be bytes')
  if (bytes.length > SEALED_SENDER_MAX_BYTES) oversized('inner payload exceeds 128 KiB')
  if (bytes.length === 0) malformed('inner payload is empty')
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    malformed('inner payload is not JSON')
  }
  if (!isRecord(parsed)) malformed('inner payload must be an object')
  for (const key of Object.keys(parsed)) {
    if (!INNER_KEYS.has(key)) malformed(`unknown inner field ${key}`)
  }
  if (parsed.v === undefined) malformed('inner version is missing')
  if (parsed.v !== 1) {
    throw new SealedSenderError(
      'SEALED_SENDER_UNSUPPORTED_VERSION',
      `unsupported inner version ${String(parsed.v)}`
    )
  }
  if (!isNonEmptyString(parsed.senderUserId)) malformed('senderUserId is empty')
  if (!isNonEmptyString(parsed.conversationId)) malformed('conversationId is empty')
  if (!isNonEmptyString(parsed.content)) malformed('content is empty')
  const senderDeviceKey = decodeBase64UrlField(parsed.senderDeviceKey, 'senderDeviceKey')
  if (senderDeviceKey.length !== XWING_PUBLIC_KEY_BYTES) {
    malformed('senderDeviceKey must be 1216 bytes')
  }
  const senderSigningKeyV2 = decodeBase64UrlField(parsed.senderSigningKeyV2, 'senderSigningKeyV2')
  if (senderSigningKeyV2.length !== ML_DSA_65_PUBLIC_KEY_BYTES) {
    malformed('senderSigningKeyV2 must be 1952 bytes')
  }
  const signature = decodeBase64UrlField(parsed.sig, 'sig')
  if (signature.length !== ML_DSA_65_SIGNATURE_BYTES) {
    malformed('sig must be 3309 bytes')
  }
  let senderUsernameHash: string | undefined
  if (parsed.senderUsernameHash !== undefined) {
    if (
      !isNonEmptyString(parsed.senderUsernameHash) ||
      !/^[A-Za-z0-9_-]{43}$/.test(parsed.senderUsernameHash)
    ) {
      malformed('senderUsernameHash must be base64url of 32 bytes')
    }
    senderUsernameHash = parsed.senderUsernameHash
  }
  let groupEnvelope: string | undefined
  if (parsed.groupEnvelope !== undefined) {
    if (!isNonEmptyString(parsed.groupEnvelope)) malformed('groupEnvelope is empty')
    decodeBase64UrlField(parsed.groupEnvelope, 'groupEnvelope')
    groupEnvelope = parsed.groupEnvelope
  }
  return {
    version: 1,
    senderUserId: parsed.senderUserId,
    senderDeviceKey,
    senderSigningKeyV2,
    ...(senderUsernameHash ? { senderUsernameHash } : {}),
    conversationId: parsed.conversationId,
    content: parsed.content,
    ...(groupEnvelope ? { groupEnvelope } : {}),
    signature
  }
}

export function sealedSenderAssertionTranscript(input: SealedSenderAssertionInput): Uint8Array {
  const kindCode = sealedSenderKindCode(input.kind)
  if (!isNonEmptyString(input.conversationId)) malformed('conversationId is empty')
  if (typeof input.content !== 'string' || input.content.length === 0) {
    malformed('content is empty')
  }
  assertSafeBucket(input.bucket)
  const recipientHandle = decodeSealedSenderHandle(input.recipientHandle)
  const encoder = new TextEncoder()
  const domain = encoder.encode(SEALED_SENDER_ASSERTION_DOMAIN)
  const conversation = encoder.encode(input.conversationId)
  const content = encoder.encode(input.content)
  const out = new Uint8Array(
    domain.length + 1 + 4 + conversation.length + 4 + 32 + 4 + content.length + 8
  )
  const view = new DataView(out.buffer)
  let offset = 0
  out.set(domain, offset)
  offset += domain.length
  out[offset++] = kindCode
  view.setUint32(offset, conversation.length, false)
  offset += 4
  out.set(conversation, offset)
  offset += conversation.length
  view.setUint32(offset, recipientHandle.length, false)
  offset += 4
  out.set(recipientHandle, offset)
  offset += recipientHandle.length
  view.setUint32(offset, content.length, false)
  offset += 4
  out.set(content, offset)
  offset += content.length
  writeU64(view, offset, input.bucket)
  return out
}

export function signSealedSenderAssertion(
  input: SealedSenderAssertionInput,
  signingSecretKey: Uint8Array
): Uint8Array {
  if (!isUint8Array(signingSecretKey) || signingSecretKey.length !== ML_DSA_65_SECRET_KEY_BYTES) {
    malformed('signingSecretKey must be an ML-DSA-65 secret key')
  }
  return mlDsaSign(sealedSenderAssertionTranscript(input), signingSecretKey)
}

export function verifySealedSenderAssertion(
  input: SealedSenderAssertionInput,
  signature: Uint8Array,
  signingPublicKey: Uint8Array
): boolean {
  try {
    if (
      !isUint8Array(signature) ||
      signature.length !== ML_DSA_65_SIGNATURE_BYTES ||
      !isUint8Array(signingPublicKey) ||
      signingPublicKey.length !== ML_DSA_65_PUBLIC_KEY_BYTES
    ) {
      return false
    }
    return mlDsaVerify(signature, sealedSenderAssertionTranscript(input), signingPublicKey)
  } catch {
    return false
  }
}

export function packSealedSenderOuter(envelope: SealedSenderEnvelope): Uint8Array {
  if (envelope.version !== 1) {
    throw new SealedSenderError(
      'SEALED_SENDER_UNSUPPORTED_VERSION',
      `unsupported outer version ${String(envelope.version)}`
    )
  }
  const kindCode = sealedSenderKindCode(envelope.kind)
  const recipientHandle = decodeSealedSenderHandle(envelope.recipientHandle)
  assertSafeBucket(envelope.bucket)
  if (!isUint8Array(envelope.sealed) || !isPqSealV2(envelope.sealed)) {
    malformed('sealed must be a pq_box_seal_v2 envelope')
  }
  const total = SEALED_SENDER_HEADER_BYTES + envelope.sealed.length
  if (total > sealedSenderMaxBytesForKind(envelope.kind)) {
    oversized(`${envelope.kind} envelope exceeds its byte limit`)
  }
  const out = new Uint8Array(total)
  const view = new DataView(out.buffer)
  view.setUint32(0, SEALED_SENDER_MAGIC, false)
  out[4] = SEALED_SENDER_VERSION
  out[5] = kindCode
  out.set(recipientHandle, 6)
  writeU64(view, 38, envelope.bucket)
  view.setUint32(46, envelope.sealed.length, false)
  out.set(envelope.sealed, SEALED_SENDER_HEADER_BYTES)
  return out
}

export function parseSealedSenderOuter(bytes: Uint8Array): SealedSenderEnvelope {
  if (!isUint8Array(bytes)) malformed('outer envelope must be bytes')
  if (bytes.length > SEALED_SENDER_MAX_BYTES) oversized('outer envelope exceeds 128 KiB')
  if (bytes.length < SEALED_SENDER_HEADER_BYTES) malformed('outer envelope is truncated')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(0, false) !== SEALED_SENDER_MAGIC) malformed('invalid magic')
  if (bytes[4] !== SEALED_SENDER_VERSION) {
    throw new SealedSenderError(
      'SEALED_SENDER_UNSUPPORTED_VERSION',
      `unsupported outer version ${String(bytes[4])}`
    )
  }
  const kind = KIND_BY_CODE.get(bytes[5] ?? -1)
  if (!kind) malformed('unknown kind code')
  const recipientHandle = bytes.slice(6, 38)
  const bucket = readU64(view, 38)
  const sealedLen = view.getUint32(46, false)
  if (sealedLen < 1 || SEALED_SENDER_HEADER_BYTES + sealedLen !== bytes.length) {
    malformed('sealed length does not match envelope length')
  }
  if (bytes.length > sealedSenderMaxBytesForKind(kind)) {
    oversized(`${kind} envelope exceeds its byte limit`)
  }
  const sealed = bytes.slice(SEALED_SENDER_HEADER_BYTES)
  if (!isPqSealV2(sealed)) malformed('sealed is not a pq_box_seal_v2 envelope')
  return { version: 1, kind, recipientHandle, bucket, sealed }
}

export function encodeSealedSenderPayload(envelope: SealedSenderEnvelope): string {
  return sealedSenderBytesToBase64Url(packSealedSenderOuter(envelope))
}

export function decodeSealedSenderPayloadBytes(payload: string | Uint8Array): Uint8Array {
  if (typeof payload === 'string') {
    if (payload.length > Math.ceil((SEALED_SENDER_MAX_BYTES * 4) / 3)) {
      oversized('base64url payload exceeds 128 KiB')
    }
    return sealedSenderBase64UrlToBytes(payload)
  }
  if (!isUint8Array(payload)) malformed('payload must be base64url or bytes')
  return payload
}

export function decodeSealedSenderPayload(payload: string | Uint8Array): SealedSenderEnvelope {
  return parseSealedSenderOuter(decodeSealedSenderPayloadBytes(payload))
}

export function sealedSenderReplayTag(envelope: SealedSenderEnvelope): string {
  const bytes = packSealedSenderOuter(envelope)
  const hash = blake2b(bytes, { dkLen: 32 })
  let hex = ''
  for (const byte of hash) hex += byte.toString(16).padStart(2, '0')
  return hex
}
