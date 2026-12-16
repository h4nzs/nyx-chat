// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

export enum TransportOpCode {
  CHAFF = 0x00,
  CHAT_MESSAGE = 0x01,
  KEY_SYNC = 0x02,
  WEBRTC_SIGNAL = 0x03,
  WEBRTC_ICE = 0x04,
  ACK = 0x06,
  KICK = 0x07,
  HANDSHAKE = 0x0a,
  // Capability negotiation is transport-local: the sidecar never forwards it.
  // Old clients send nothing, so their behavior does not change.
  HELLO = 0x0b
}

// Capability negotiation: without it, every new feature must guess from a
// version byte in the payload, a pattern that already proved fragile.

export const TRANSPORT_PROTOCOL_VERSION = 1

export const CLIENT_CAPABILITIES = {
  /** Client understands capability HELLO/ACK. */
  HELLO_V1: 'hello-v1',
  /** Key-transparency lite readiness. */
  KT_LITE: 'kt-lite',
  /** SPQR-style PQ ratchet readiness. */
  SPQR_RATCHET: 'spqr-ratchet',
  /** PQ crypto v2 migration readiness (bundle/X3DH/sealed-box KEM). */
  PQ_V2: 'pq-v2',
  /** Client writes encrypted receipt batches instead of status events. */
  RECEIPT_BATCHES: 'receipt-batches-v1'
  // No multi-device capability exists on purpose. NYX keeps one active device
  // per account as a security property, so advertising it would mislead.
} as const

export type ClientCapability = (typeof CLIENT_CAPABILITIES)[keyof typeof CLIENT_CAPABILITIES]

/**
 * Capabilities this deployment understands, used by BOTH relays: the Rust
 * WebTransport sidecar and the Node WSS gateway. They must advertise the same
 * list, or message behavior changes just because the transport fell back to
 * WSS. Removing `spqr-ratchet` here is a deployment-level kill switch.
 */
export const SERVER_CAPABILITIES: readonly string[] = [
  CLIENT_CAPABILITIES.HELLO_V1,
  CLIENT_CAPABILITIES.SPQR_RATCHET,
  CLIENT_CAPABILITIES.PQ_V2,
  // The server stores and fetches opaque receipt batches. Web client and server
  // ship in one release, so no fallback path is needed; the flag lets other
  // clients detect the API shape.
  CLIENT_CAPABILITIES.RECEIPT_BATCHES
]

export interface TransportHello {
  /** Transport protocol version of the sender. */
  v: number
  /** Capabilities the sender supports; unknown values are ignored. */
  caps: string[]
}

/** Parse limit: a HELLO payload must not become a DoS vector. */
export const HELLO_MAX_CAPS = 32
export const HELLO_MAX_CAP_LENGTH = 64
export const HELLO_MAX_VERSION = 65535

/** HELLO/ACK payload: UTF-8 JSON `{"v":1,"caps":[...]}`. */
export function encodeTransportHello(hello: TransportHello): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ v: hello.v, caps: hello.caps }))
}

/**
 * Validate a capability list from the network. Shared by the WT HELLO payload
 * and the WSS `handshake.auth.capabilities` field, so the anti-DoS limits are
 * part of the contract. Returns `null` on a bad shape; the caller treats that
 * as legacy (empty list), not a fatal error, because old clients never send it.
 * Duplicates are dropped and order is kept.
 */
export function sanitizeCapabilityList(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > HELLO_MAX_CAPS) return null

  const clean: string[] = []
  for (const cap of raw) {
    if (typeof cap !== 'string') return null
    if (cap.length === 0 || cap.length > HELLO_MAX_CAP_LENGTH) return null
    if (!clean.includes(cap)) clean.push(cap)
  }
  return clean
}

/**
 * Parse HELLO/ACK. Returns `null` on a bad shape; the caller treats a null
 * result as legacy, not as a fatal error.
 */
export function parseTransportHello(raw: Uint8Array | string): TransportHello | null {
  let text: string
  if (typeof raw === 'string') {
    text = raw
  } else {
    try {
      text = new TextDecoder().decode(raw)
    } catch {
      return null
    }
  }
  if (text.length === 0 || text.length > 4096) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null

  const { v, caps } = parsed as { v?: unknown; caps?: unknown }
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > HELLO_MAX_VERSION) return null
  const clean = sanitizeCapabilityList(caps)
  if (clean === null) return null

  return { v, caps: clean }
}

/**
 * Client-server capability intersection, ordered by the client list. Unknown
 * capabilities never appear, so a newer client with experimental flags is not
 * treated as different.
 */
export function negotiateCapabilities(
  client: readonly string[],
  server: readonly string[]
): string[] {
  const offered = new Set(server)
  const seen = new Set<string>()
  const result: string[] = []
  for (const cap of client) {
    if (!offered.has(cap)) continue
    if (seen.has(cap)) continue
    seen.add(cap)
    result.push(cap)
  }
  return result
}

/** Does the negotiated capability list contain `cap`? */
export function supportsCapability(
  capabilities: readonly string[] | undefined,
  cap: string
): boolean {
  return !!capabilities && capabilities.includes(cap)
}

export type BinaryPayload = Uint8Array

export interface WebRtcSignalPayload {
  to: string
  type: 'request' | 'accept' | 'reject' | 'end' | 'offer' | 'answer' | 'ice-candidate'
  payload: BinaryPayload
}

export type TransportWorkerToMain =
  // `generation` identifies a connection attempt. The main thread drops events
  // from a replaced connection, so a stale DISCONNECTED or a server kick is not
  // read as a failure of the active connection. Optional for old senders.
  | { type: 'CONNECTED'; generation?: number }
  | { type: 'DISCONNECTED'; reason: string; generation?: number }
  | { type: 'ERROR'; error: string; generation?: number }
  | { type: 'DATA_RECEIVED'; opCode: TransportOpCode; payload: BinaryPayload }
  | { type: 'HANDSHAKE_COMPLETED'; success: boolean; error?: string }

export type MainToTransportWorker =
  | {
      type: 'CONNECT'
      url: string
      token: string
      certificateHash?: string
      deviceIdentity?: string
    }
  | { type: 'DISCONNECT' }
  | { type: 'SEND_STREAM'; opCode: TransportOpCode; payload: BinaryPayload }
  | { type: 'SEND_DATAGRAM'; opCode: TransportOpCode; payload: BinaryPayload }
  | { type: 'START_HANDSHAKE'; payload: BinaryPayload }
  // Capability HELLO must use the bidi stream: the server replies on the same
  // stream. `SEND_STREAM` opens a uni stream that cannot be answered and would
  // reach `nyx:upstream:11`, which breaks the transport-local rule.
  | { type: 'CAPABILITY_HELLO'; payload: BinaryPayload }
  // Chaff profile from the main thread: a background tab stops sending, and
  // interval/size can change without a reload. The worker clamps all values.
  | {
      type: 'CHAFF_CONFIG'
      enabled?: boolean
      intervalMs?: number
      jitterMs?: number
      sizeBytes?: number
    }
