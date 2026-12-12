// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [AUDIT PASS 3 — N3-01] Write gate for `SessionKey` rows (blind session-key relay).
 *
 * `POST /api/session-keys/:conversationId/ratchet` used to only check that the
 * conversation EXISTED, then write a `SessionKey` row for any `deviceId`.
 * That was dangerous precisely because pass 2 uses `SessionKey` as
 * **participant proof** (`utils/conversationParticipants.ts`,
 * `conversationPresence.ts`): anyone authenticated could mint membership for
 * themselves, then use that fake proof to delete another user's 1:1 view-once
 * message or open the presence channel of a conversation they do not belong to.
 *
 * Rules enforced here (order: shape → caller → device):
 *
 *   1. `keys` is capped (`MAX_RELAY_KEYS`) and every entry is shape-validated —
 *      without a cap, one request could write unlimited rows.
 *   2. The caller MUST already be a proven participant through proof it
 *      **cannot write itself for that conversation**: a membership row (written
 *      by the server, token-keyed) or an opaque-tagged receipt. `SessionKey` is
 *      deliberately NOT used as proof here — it is the proof being written
 *      (circular, exactly the hole being closed).
 *   3. Every `deviceId` must be a real device; when it does not belong to the
 *      caller, its owner must also be a proven participant. Without this, a
 *      legitimate participant could still inject another person's device into
 *      their conversation (presence leak).
 *
 * Fail-closed: no proof → 403, not silently accepted.
 */

import { conversationScopedTag } from './atRestSecrets.js'
import {
  filterConversationMembers,
  type ConversationMembershipLookup,
} from './routingIdentity.js'
import type { ClientSessionKeyPayload } from './sessionKeys.js'

/** Same as the message recipient cap: one ratchet must not send more. */
export const MAX_RELAY_KEYS = 500
/** The same cap for `initialKeysPerDevice` when a conversation is created (N4-01). */
export const MAX_INITIAL_SESSION_KEYS = MAX_RELAY_KEYS
/** STANDARD base64: the creation path decodes with `Buffer.from(x, 'base64')`. */
const BASE64_STANDARD = /^[A-Za-z0-9+/]+={0,2}$/
const MAX_SESSION_ID = 128
const MAX_DEVICE_ID = 128
/** Sealed session key per device; 8 KB is far above the real size. */
const MAX_KEY_B64 = 8192
const BASE64URL = /^[A-Za-z0-9_-]+$/

export interface SessionKeyRelayGuardDb extends ConversationMembershipLookup {
  receiptBatch: {
    findMany(args: {
      where: Record<string, unknown>
      select: { readerTag?: boolean }
    }): Promise<Array<{ readerTag?: string }>>
  }
  device: {
    findMany(args: {
      where: Record<string, unknown>
      select: { id?: boolean; userId?: boolean }
    }): Promise<Array<{ id: string; userId?: string | null }>>
  }
  sessionKey: {
    findMany(args: {
      where: Record<string, unknown>
      select: { deviceId?: boolean; device?: { select: { userId?: boolean } } }
    }): Promise<Array<{
      deviceId?: string
      device?: { userId?: string | null } | null
    }>>
  }
}

export type RelayDecision =
  | { ok: true; keys: ClientSessionKeyPayload[] }
  | { ok: false; status: number; error: string }

export interface InitialSessionEntry {
  deviceId: string
  encryptedKey: string
  initiatorCiphertexts: string | null
}

export type InitialSessionDecision =
  | { ok: true; entries: InitialSessionEntry[] }
  | { ok: false; status: number; error: string }

function isBase64Standard(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && BASE64_STANDARD.test(value)
}

function isBase64Url(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && BASE64URL.test(value)
}

/** Normalisasi + validasi bentuk payload klien. */
function normalizeKeys(keys: unknown): ClientSessionKeyPayload[] | { error: string } {
  if (!Array.isArray(keys)) return { error: 'keys must be an array' }
  if (keys.length === 0) return { error: 'keys must not be empty' }
  if (keys.length > MAX_RELAY_KEYS) return { error: `too many keys (max ${MAX_RELAY_KEYS})` }

  const byDevice = new Map<string, ClientSessionKeyPayload>()
  for (const raw of keys) {
    if (!raw || typeof raw !== 'object') return { error: 'invalid key entry' }
    const entry = raw as Record<string, unknown>
    if (typeof entry.deviceId !== 'string' || entry.deviceId.length === 0 || entry.deviceId.length > MAX_DEVICE_ID) {
      return { error: 'invalid deviceId' }
    }
    if (!isBase64Url(entry.encryptedKey, MAX_KEY_B64)) {
      return { error: 'invalid encryptedKey' }
    }
    if (entry.initiatorCiphertexts !== undefined && entry.initiatorCiphertexts !== null
        && !isBase64Url(entry.initiatorCiphertexts, MAX_KEY_B64)) {
      return { error: 'invalid initiatorCiphertexts' }
    }
    // A duplicate deviceId in one request = an attempt to write twice for the
    // same device; the first entry wins (deterministic).
    if (byDevice.has(entry.deviceId)) continue
    byDevice.set(entry.deviceId, {
      deviceId: entry.deviceId,
      encryptedKey: entry.encryptedKey,
      ...(typeof entry.initiatorCiphertexts === 'string'
        ? { initiatorCiphertexts: entry.initiatorCiphertexts }
        : {}),
      ...(entry.isInitiator === true ? { isInitiator: true } : {}),
    })
  }
  return Array.from(byDevice.values())
}

/**
 * Proven participants for a set of ids — membership (a token-keyed row written
 * by the server) OR an opaque-tagged receipt in this conversation. Does not use
 * `SessionKey` (see the module note).
 */
async function provenParticipants(
  db: SessionKeyRelayGuardDb,
  conversationId: string,
  userIds: string[]
): Promise<Set<string>> {
  const wanted = Array.from(new Set(userIds.filter((id) => typeof id === 'string' && id.length > 0)))
  if (wanted.length === 0) return new Set()

  const members = new Set(
    await filterConversationMembers(db, conversationId, wanted, { verifiedOnly: true })
      .catch(() => [] as string[])
  )

  // [PASS-3 N3-01] Third proof: the caller's device already has a `SessionKey`
  // row WRITTEN BY THE SERVER when the conversation was created. That marked
  // row cannot be created through the ratchet endpoint (see the "enrolled"
  // rule below), so it is a legitimate bootstrap anchor for a 1:1 with no roster.
  const bootstrapOwners = await db.sessionKey.findMany({
    where: { conversationId, issuedByServer: true },
    select: { device: { select: { userId: true } } },
  }).catch(() => [] as Array<{ device?: { userId?: string | null } | null }>)
  for (const row of bootstrapOwners) {
    const owner = row.device?.userId
    if (typeof owner === 'string' && wanted.includes(owner)) members.add(owner)
  }

  const remaining = wanted.filter((id) => !members.has(id))
  if (remaining.length === 0) return members

  // [docs/44 A] Receipt proof is now an opaque ReceiptBatch row: readerTag is
  // the same per-conversation peppered tag, never a raw userId.
  const receipts = await db.receiptBatch.findMany({
    where: {
      conversationId,
      readerTag: { in: remaining.map((id) => conversationScopedTag(conversationId, id)) },
    },
    select: { readerTag: true },
  }).catch(() => [] as Array<{ readerTag?: string }>)

  const tags = new Set(receipts.map((row) => row.readerTag).filter((tag): tag is string => typeof tag === 'string'))
  for (const userId of remaining) {
    if (tags.has(conversationScopedTag(conversationId, userId))) members.add(userId)
  }
  return members
}

/**
 * [AUDIT PASS 4 — N4-01] `initialSession` validation at conversation creation.
 *
 * This path is the ONLY one allowed to write `SessionKey.issuedByServer` rows
 * (the participant-proof anchor), but pass 3 only closed the ratchet endpoint —
 * the creation endpoint wrote any `deviceId` without an owner check, without a
 * cap, and without shape validation. Anyone with an account could "register"
 * another person's real device into a conversation they created (without a
 * notification), and the victim then appeared in the attacker's presence, could
 * be sent `typing`, and became a proven participant for ratchet writes.
 *
 * Rules applied = the ratchet guard rules: cap 500, `deviceId` ≤128,
 * `encryptedKey` base64 ≤8 KB, duplicates merged, and **every device must belong
 * to `userIds` or the caller**. When no device is legitimate → 400
 * (do not write empty rows).
 */
export async function authorizeInitialSessionKeys(
  db: SessionKeyRelayGuardDb,
  input: {
    allowedUserIds: string[]
    initialKeysPerDevice: Record<string, unknown>
    initiatorCiphertextsPerDevice?: Record<string, unknown>
  }
): Promise<InitialSessionDecision> {
  const allowed = new Set(input.allowedUserIds.filter((id) => typeof id === 'string' && id.length > 0))
  const entriesByDevice = new Map<string, InitialSessionEntry>()

  const deviceIds: string[] = []
  for (const [deviceId, encryptedKey] of Object.entries(input.initialKeysPerDevice)) {
    if (typeof deviceId !== 'string' || deviceId.length === 0 || deviceId.length > MAX_DEVICE_ID) {
      return { ok: false, status: 400, error: 'INVALID_DEVICE_ID: deviceId must be 1-128 chars' }
    }
    if (!isBase64Standard(encryptedKey, MAX_KEY_B64)) {
      return { ok: false, status: 400, error: 'INVALID_ENCRYPTED_KEY: expected base64 up to 8 KB' }
    }
    const cipher = input.initiatorCiphertextsPerDevice?.[deviceId]
    if (cipher !== undefined && cipher !== null && !isBase64Standard(cipher, MAX_KEY_B64)) {
      return { ok: false, status: 400, error: 'INVALID_INITIATOR_CIPHERTEXT: expected base64 up to 8 KB' }
    }
    if (entriesByDevice.size >= MAX_INITIAL_SESSION_KEYS && !entriesByDevice.has(deviceId)) {
      return { ok: false, status: 400, error: `too many initial keys (max ${MAX_INITIAL_SESSION_KEYS})` }
    }
    deviceIds.push(deviceId)
    entriesByDevice.set(deviceId, {
      deviceId,
      encryptedKey,
      initiatorCiphertexts: typeof cipher === 'string' ? cipher : null,
    })
  }

  if (deviceIds.length === 0) {
    return { ok: false, status: 400, error: 'INITIAL_SESSION_EMPTY: no device keys provided' }
  }

  const devices = await db.device.findMany({
    where: { id: { in: deviceIds } },
    select: { id: true, userId: true },
  }).catch(() => [] as Array<{ id: string; userId?: string | null }>)
  const ownerByDevice = new Map(devices.map((device) => [device.id, device.userId ?? null]))

  const entries: InitialSessionEntry[] = []
  for (const entry of entriesByDevice.values()) {
    const owner = ownerByDevice.get(entry.deviceId)
    if (owner === undefined) {
      return { ok: false, status: 403, error: 'SESSION_KEY_UNKNOWN_DEVICE: device not found' }
    }
    if (owner === null || !allowed.has(owner)) {
      return { ok: false, status: 403, error: 'SESSION_KEY_FOREIGN_DEVICE: device owner is not in this conversation' }
    }
    entries.push(entry)
  }

  return { ok: true, entries }
}

/**
 * Decide whether the caller may write `SessionKey` rows for this conversation,
 * and for which devices.
 */
export async function authorizeSessionKeyRelay(
  db: SessionKeyRelayGuardDb,
  input: { conversationId: string; callerId: string; sessionId: unknown; keys: unknown }
): Promise<RelayDecision> {
  const { conversationId, callerId } = input
  if (!conversationId) return { ok: false, status: 400, error: 'conversationId required' }
  if (typeof input.sessionId !== 'string' || input.sessionId.length === 0 || input.sessionId.length > MAX_SESSION_ID) {
    return { ok: false, status: 400, error: 'invalid sessionId' }
  }

  const normalized = normalizeKeys(input.keys)
  if (!Array.isArray(normalized)) {
    return { ok: false, status: 400, error: normalized.error }
  }

  // (2) The caller must already be a proven participant — proof it did not write itself.
  const callerProven = await provenParticipants(db, conversationId, [callerId])
  if (!callerProven.has(callerId)) {
    return { ok: false, status: 403, error: 'SESSION_KEY_NOT_PARTICIPANT: caller has no proof of membership in this conversation' }
  }

  // (3) Every device must be real; another person's device only when its owner
  // is also a proven participant. Without this, a legitimate participant could
  // pull a stranger's device into their conversation (that row makes the victim
  // appear in their presence).
  const deviceIds = normalized.map((key) => key.deviceId)
  const devices = await db.device.findMany({
    where: { id: { in: deviceIds } },
    select: { id: true, userId: true },
  }).catch(() => [] as Array<{ id: string; userId?: string | null }>)
  const ownerByDevice = new Map(devices.map((device) => [device.id, device.userId ?? null]))

  const unknownDevice = deviceIds.find((id) => !ownerByDevice.has(id))
  if (unknownDevice !== undefined) {
    return { ok: false, status: 403, error: 'SESSION_KEY_UNKNOWN_DEVICE: device not found' }
  }

  // Devices already registered in this conversation (any row: created here or
  // by an earlier ratchet). A write may ONLY be a rotation for that device or
  // for the caller's own device — ratchet must not become a registration path
  // for a new device/user.
  const enrolledRows = await db.sessionKey.findMany({
    where: { conversationId, deviceId: { in: deviceIds } },
    select: { deviceId: true },
  }).catch(() => [] as Array<{ deviceId?: string }>)
  const enrolled = new Set(
    enrolledRows.map((row) => row.deviceId).filter((id): id is string => typeof id === 'string')
  )
  const notEnrolled = normalized.find((key) => ownerByDevice.get(key.deviceId) !== callerId && !enrolled.has(key.deviceId))
  if (notEnrolled) {
    return { ok: false, status: 403, error: 'SESSION_KEY_NOT_ENROLLED: device was never part of this conversation' }
  }

  const peerIds = Array.from(new Set(
    normalized
      .map((key) => ownerByDevice.get(key.deviceId) ?? '')
      .filter((owner): owner is string => owner.length > 0 && owner !== callerId)
  ))
  if (peerIds.length > 0) {
    const peerProven = await provenParticipants(db, conversationId, [...peerIds, callerId])
    const unprovenPeer = peerIds.find((id) => !peerProven.has(id))
    if (unprovenPeer !== undefined) {
      return { ok: false, status: 403, error: 'SESSION_KEY_UNKNOWN_PEER: target device owner is not a proven participant' }
    }
  }

  return { ok: true, keys: normalized }
}
