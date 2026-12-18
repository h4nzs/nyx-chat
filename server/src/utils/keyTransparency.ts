// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import http2 from 'node:http2'
import { createHash } from 'node:crypto'
import { encodeKtValueV2, ML_DSA_65_PUBLIC_KEY_BYTES, XWING_PUBLIC_KEY_BYTES } from '@nyx/shared'

import { incCounter, setGauge, KT_WRITES, KT_LAST_SUCCESS } from './metrics.js'
import { redisClient } from '../lib/redis.js'

export const KT_USERNAME_HASH_PREFIX = 0x75

export const KT_USERNAME_HASH_BYTES = 32

export const KT_KEY_VERSION_REGISTRATION = 1
export const KT_KEY_VERSION_RECOVERY = 2
export const KT_KEY_VERSION_ROTATION = 3

export const KT_UPDATE_GRPC_PATH = '/kt_test.KeyTransparencyTestService/Update'

export const KT_DEDUPE_TTL_MS = 10 * 60 * 1000

function varint(value: number | bigint): Uint8Array {
  let v = typeof value === 'bigint' ? value : BigInt(value)
  const out: number[] = []
  while (v > 0x7fn) {
    out.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  out.push(Number(v))
  return new Uint8Array(out)
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.length
  }
  return out
}

const bytesField = (field: number, value: Uint8Array): Uint8Array =>
  concatBytes(varint((field << 3) | 2), varint(value.length), value)
const messageField = (field: number, encoded: Uint8Array): Uint8Array => bytesField(field, encoded)
const boolField = (field: number, value: boolean): Uint8Array =>
  value ? concatBytes(varint(field << 3), varint(1)) : new Uint8Array(0)
const uintField = (field: number, value: number | bigint): Uint8Array =>
  concatBytes(varint(field << 3), varint(value))

export interface KtConsistency {
  last?: number | bigint
  distinguished?: number | bigint
}

export interface KtUpdateRequest {
  searchKey: Uint8Array
  value: Uint8Array
  consistency?: KtConsistency
  returnUpdateResponse?: boolean
}

export function encodeKtUpdateRequest(request: KtUpdateRequest): Uint8Array {
  const parts: Uint8Array[] = [bytesField(1, request.searchKey), bytesField(2, request.value)]

  // The consistency field must be present (even empty) or the KT server rejects the update.
  const consistency: Uint8Array[] = []
  if (request.consistency?.last !== undefined)
    consistency.push(uintField(1, request.consistency.last))
  if (request.consistency?.distinguished !== undefined) {
    consistency.push(uintField(2, request.consistency.distinguished))
  }
  parts.push(messageField(3, concatBytes(...consistency)))

  parts.push(boolField(5, request.returnUpdateResponse === true))
  return concatBytes(...parts)
}

function readVarint(bytes: Uint8Array, offset: number): { value: bigint; next: number } | null {
  let value = 0n
  let shift = 0n
  let index = offset
  while (index < bytes.length) {
    const byte = bytes[index]!
    value |= BigInt(byte & 0x7f) << shift
    index++
    if ((byte & 0x80) === 0) return { value, next: index }
    shift += 7n
    if (shift > 63n) return null
  }
  return null
}

export function decodeProtoFields(bytes: Uint8Array): Map<number, Array<Uint8Array | bigint>> {
  const fields = new Map<number, Array<Uint8Array | bigint>>()
  let offset = 0
  while (offset < bytes.length) {
    const key = readVarint(bytes, offset)
    if (!key) break
    const field = Number(key.value >> 3n)
    const wire = Number(key.value & 0x7n)
    offset = key.next
    if (wire === 0) {
      const value = readVarint(bytes, offset)
      if (!value) break
      offset = value.next
      fields.set(field, [...(fields.get(field) ?? []), value.value])
    } else if (wire === 2) {
      const len = readVarint(bytes, offset)
      if (!len) break
      const start = len.next
      const end = start + Number(len.value)
      if (end > bytes.length) break
      fields.set(field, [...(fields.get(field) ?? []), bytes.subarray(start, end)])
      offset = end
    } else if (wire === 5) {
      offset += 4
    } else if (wire === 1) {
      offset += 8
    } else {
      break
    }
  }
  return fields
}

export interface KtUpdateResponseSummary {
  treeSize: bigint | null
  vrfProofLength: number | null
  hasUpdateProof: boolean
}

export function summarizeKtUpdateResponse(bytes: Uint8Array): KtUpdateResponseSummary {
  if (bytes.length === 0) return { treeSize: null, vrfProofLength: null, hasUpdateProof: false }

  const response = decodeProtoFields(bytes)
  const treeHead = response.get(1)?.[0]
  let treeSize: bigint | null = null
  if (treeHead instanceof Uint8Array) {
    const fullTreeHead = decodeProtoFields(treeHead)
    const head = fullTreeHead.get(1)?.[0]
    if (head instanceof Uint8Array) {
      const value = decodeProtoFields(head).get(1)?.[0]
      if (typeof value === 'bigint') treeSize = value
    }
  }
  const vrfProof = response.get(2)?.[0]
  return {
    treeSize,
    vrfProofLength: vrfProof instanceof Uint8Array ? vrfProof.length : null,
    hasUpdateProof: response.has(3) || response.has(4)
  }
}

export function frameGrpcMessage(message: Uint8Array): Uint8Array {
  const frame = new Uint8Array(5 + message.length)
  frame[0] = 0
  new DataView(frame.buffer).setUint32(1, message.length, false)
  frame.set(message, 5)
  return frame
}

export function parseGrpcFrames(buffer: Uint8Array): { messages: Uint8Array[]; rest: Uint8Array } {
  const messages: Uint8Array[] = []
  let offset = 0
  while (buffer.length - offset >= 5) {
    const view = new DataView(buffer.buffer, buffer.byteOffset + offset, 5)
    const compressed = buffer[offset]!
    const length = view.getUint32(1, false)
    if (buffer.length - offset - 5 < length) break
    if (compressed !== 0) throw new Error('GRPC_COMPRESSED_MESSAGE_UNSUPPORTED')
    messages.push(buffer.subarray(offset + 5, offset + 5 + length))
    offset += 5 + length
  }
  return { messages, rest: buffer.subarray(offset) }
}

export interface KtTransport {
  update(requestBytes: Uint8Array): Promise<Uint8Array>
}

export function createGrpcKtTransport(input: {
  endpoint: string
  timeoutMs?: number
}): KtTransport {
  const timeoutMs = input.timeoutMs ?? 5000

  return {
    update(requestBytes: Uint8Array): Promise<Uint8Array> {
      return new Promise<Uint8Array>((resolve, reject) => {
        let settled = false
        const client = http2.connect(input.endpoint)
        const finish = (error: Error | null, value?: Uint8Array) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          client.close()
          if (error) reject(error)
          else resolve(value ?? new Uint8Array(0))
        }

        const timer = setTimeout(() => finish(new Error('KT_UPDATE_TIMEOUT')), timeoutMs)

        client.on('error', (err) => finish(err))

        const request = client.request({
          ':method': 'POST',
          ':path': KT_UPDATE_GRPC_PATH,
          'content-type': 'application/grpc+proto',
          te: 'trailers'
        })

        const chunks: Buffer[] = []
        let grpcStatus: string | null = null
        let grpcMessage = ''

        const readStatus = (headers: http2.IncomingHttpHeaders) => {
          const status = headers['grpc-status']
          if (typeof status === 'string' || typeof status === 'number') grpcStatus = String(status)
          const message = headers['grpc-message']
          if (typeof message === 'string' && message.length > 0) {
            try {
              grpcMessage = decodeURIComponent(message)
            } catch {
              grpcMessage = message
            }
          }
        }

        request.on('response', readStatus)
        request.on('trailers', readStatus)
        request.on('data', (chunk: Buffer) => chunks.push(chunk))
        request.on('error', (err) => finish(err))
        request.on('end', () => {
          if (grpcStatus !== null && grpcStatus !== '0') {
            finish(
              new Error(
                `KT_UPDATE_GRPC_STATUS_${grpcStatus}${grpcMessage ? `:${grpcMessage}` : ''}`
              )
            )
            return
          }
          try {
            const { messages } = parseGrpcFrames(new Uint8Array(Buffer.concat(chunks)))
            finish(null, messages[0] ?? new Uint8Array(0))
          } catch (e) {
            finish(e as Error)
          }
        })

        request.end(Buffer.from(frameGrpcMessage(requestBytes)))
      })
    }
  }
}

export interface KtLogEntryInput {
  usernameHash: string
  pqIdentityKey: Uint8Array
  signingKeyV2?: Uint8Array | null
  keyVersion: number
  updatedAtDay: number
}

export interface KtLogEntry {
  searchKey: Uint8Array
  value: Uint8Array
  keyVersion: number
  entryTag: string
}

export function decodeBase64Url(value: string): Uint8Array | null {
  try {
    const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
    const buffer = Buffer.from(normalized, 'base64')
    if (buffer.length === 0) return null
    return new Uint8Array(buffer)
  } catch {
    return null
  }
}

export function ktSearchKey(usernameHash: Uint8Array): Uint8Array {
  if (usernameHash.length !== KT_USERNAME_HASH_BYTES) {
    throw new Error('KT_USERNAME_HASH_LENGTH_INVALID')
  }
  return concatBytes(new Uint8Array([KT_USERNAME_HASH_PREFIX]), usernameHash)
}

export const ktEntryTag = (searchKey: Uint8Array): string =>
  createHash('sha256').update(searchKey).digest('hex').slice(0, 16)

// Dedupe includes the value digest: a changed key must still be written.
export const ktValueDigest = (value: Uint8Array): string =>
  createHash('sha256').update(value).digest('hex').slice(0, 8)

export function buildKtLogEntry(input: KtLogEntryInput): KtLogEntry {
  const usernameHash = decodeBase64Url(input.usernameHash)
  if (!usernameHash) throw new Error('KT_USERNAME_HASH_INVALID')

  const searchKey = ktSearchKey(usernameHash)
  // No ML-DSA-65 key means the entry is skipped; the dead v1 format is not a fallback.
  if (input.pqIdentityKey.length !== XWING_PUBLIC_KEY_BYTES) {
    throw new Error('KT_V2_PQ_IDENTITY_INVALID')
  }
  if (!input.signingKeyV2 || input.signingKeyV2.length !== ML_DSA_65_PUBLIC_KEY_BYTES) {
    throw new Error('KT_V2_SIGNING_KEY_INVALID')
  }
  const value = encodeKtValueV2({
    pqIdentityKey: input.pqIdentityKey,
    signingKeyV2: input.signingKeyV2,
    keyVersion: input.keyVersion,
    updatedAtDay: input.updatedAtDay
  })
  return { searchKey, value, keyVersion: input.keyVersion, entryTag: ktEntryTag(searchKey) }
}

export interface KtDedupeStore {
  reserve(key: string, now: number): Promise<boolean>
  release(key: string): Promise<void>
}

const redisDedupeStore: KtDedupeStore = {
  async reserve(key) {
    try {
      return (await redisClient.set(key, '1', { NX: true, PX: KT_DEDUPE_TTL_MS })) === 'OK'
    } catch (error) {
      console.warn('[KT] Dedupe store unavailable — writing without dedupe:', error)
      return true
    }
  },
  async release(key) {
    await redisClient.del(key).catch(() => {})
  }
}

export interface KtTargetResult {
  ok: boolean
  skipped?: 'DISABLED' | 'DUPLICATE'
  reason?: string
  treeSize?: bigint | null
}

export type KtCommitResult = KtTargetResult

export interface KtWriteOptions {
  transport?: KtTransport
  now?: number
  dedupe?: KtDedupeStore
}

function resolveTransport(options: KtWriteOptions): KtTransport | null {
  if (options.transport) return options.transport
  const endpoint = process.env.KT_V2_SERVER_URL
  if (!endpoint) return null
  const timeoutMs = Number(process.env.KT_TIMEOUT_MS) || 5000
  return createGrpcKtTransport({ endpoint, timeoutMs })
}

async function writeEntry(
  transport: KtTransport,
  entry: KtLogEntry,
  now: number,
  dedupe: KtDedupeStore
): Promise<KtTargetResult> {
  const dedupeKey = `nyx:kt:dedupe:${entry.entryTag}:${entry.keyVersion}:${ktValueDigest(entry.value)}`
  if (!(await dedupe.reserve(dedupeKey, now))) {
    return { ok: true, skipped: 'DUPLICATE' }
  }

  try {
    const responseBytes = await transport.update(
      encodeKtUpdateRequest({
        searchKey: entry.searchKey,
        value: entry.value,
        returnUpdateResponse: true
      })
    )
    const summary = summarizeKtUpdateResponse(responseBytes)

    incCounter(KT_WRITES, { result: 'ok' })
    setGauge(KT_LAST_SUCCESS, Math.floor(now / 1000))
    return { ok: true, treeSize: summary.treeSize }
  } catch (error) {
    await dedupe.release(dedupeKey)
    const reason = error instanceof Error ? error.message : 'UNKNOWN'
    incCounter(KT_WRITES, { result: 'error' })
    console.error(
      `[KT] Log append failed (entry ${entry.entryTag}, keyVersion ${entry.keyVersion}): ${reason}`
    )
    return { ok: false, reason }
  }
}

export async function commitKeyTransparencyEntry(
  entry: KtLogEntry,
  options: KtWriteOptions = {}
): Promise<KtTargetResult> {
  const transport = resolveTransport(options)
  if (!transport) return { ok: false, skipped: 'DISABLED' }
  return writeEntry(transport, entry, options.now ?? Date.now(), options.dedupe ?? redisDedupeStore)
}

export async function publishKeyTransparencyEntry(
  input: KtLogEntryInput,
  options: KtWriteOptions = {}
): Promise<KtTargetResult> {
  if (!process.env.KT_V2_SERVER_URL && !options.transport) {
    return { ok: false, skipped: 'DISABLED' }
  }

  let entry: KtLogEntry
  try {
    entry = buildKtLogEntry(input)
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'UNKNOWN'
    const result =
      reason === 'KT_USERNAME_HASH_LENGTH_INVALID' ? 'unsupported_identifier' : 'invalid'
    incCounter(KT_WRITES, { result })
    console.warn(`[KT] Log entry skipped (keyVersion ${input.keyVersion}, ${result}): ${reason}`)
    return { ok: false, reason }
  }

  return commitKeyTransparencyEntry(entry, options)
}
