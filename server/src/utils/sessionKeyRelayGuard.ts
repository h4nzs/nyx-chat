// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// SessionKey writes are gated on proof the caller cannot write: a membership row or a tagged receipt.

import { conversationScopedTag } from './atRestSecrets.js'
import { filterConversationMembers, type ConversationMembershipLookup } from './routingIdentity.js'
import type { ClientSessionKeyPayload } from './sessionKeys.js'

export const MAX_RELAY_KEYS = 500
export const MAX_INITIAL_SESSION_KEYS = MAX_RELAY_KEYS
const BASE64_STANDARD = /^[A-Za-z0-9+/]+={0,2}$/
const MAX_SESSION_ID = 128
const MAX_DEVICE_ID = 128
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
    }): Promise<
      Array<{
        deviceId?: string
        device?: { userId?: string | null } | null
      }>
    >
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
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max &&
    BASE64_STANDARD.test(value)
  )
}

function isBase64Url(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= max && BASE64URL.test(value)
  )
}

function normalizeKeys(keys: unknown): ClientSessionKeyPayload[] | { error: string } {
  if (!Array.isArray(keys)) return { error: 'keys must be an array' }
  if (keys.length === 0) return { error: 'keys must not be empty' }
  if (keys.length > MAX_RELAY_KEYS) return { error: `too many keys (max ${MAX_RELAY_KEYS})` }

  const byDevice = new Map<string, ClientSessionKeyPayload>()
  for (const raw of keys) {
    if (!raw || typeof raw !== 'object') return { error: 'invalid key entry' }
    const entry = raw as Record<string, unknown>
    if (
      typeof entry.deviceId !== 'string' ||
      entry.deviceId.length === 0 ||
      entry.deviceId.length > MAX_DEVICE_ID
    ) {
      return { error: 'invalid deviceId' }
    }
    if (!isBase64Url(entry.encryptedKey, MAX_KEY_B64)) {
      return { error: 'invalid encryptedKey' }
    }
    if (
      entry.initiatorCiphertexts !== undefined &&
      entry.initiatorCiphertexts !== null &&
      !isBase64Url(entry.initiatorCiphertexts, MAX_KEY_B64)
    ) {
      return { error: 'invalid initiatorCiphertexts' }
    }
    if (byDevice.has(entry.deviceId)) continue
    byDevice.set(entry.deviceId, {
      deviceId: entry.deviceId,
      encryptedKey: entry.encryptedKey,
      ...(typeof entry.initiatorCiphertexts === 'string'
        ? { initiatorCiphertexts: entry.initiatorCiphertexts }
        : {}),
      ...(entry.isInitiator === true ? { isInitiator: true } : {})
    })
  }
  return Array.from(byDevice.values())
}

async function provenParticipants(
  db: SessionKeyRelayGuardDb,
  conversationId: string,
  userIds: string[]
): Promise<Set<string>> {
  const wanted = Array.from(
    new Set(userIds.filter((id) => typeof id === 'string' && id.length > 0))
  )
  if (wanted.length === 0) return new Set()

  const members = new Set(
    await filterConversationMembers(db, conversationId, wanted, { verifiedOnly: true }).catch(
      () => [] as string[]
    )
  )

  // A SessionKey row written at creation is a valid bootstrap anchor; the ratchet cannot create one.
  const bootstrapOwners = await db.sessionKey
    .findMany({
      where: { conversationId, issuedByServer: true },
      select: { device: { select: { userId: true } } }
    })
    .catch(() => [] as Array<{ device?: { userId?: string | null } | null }>)
  for (const row of bootstrapOwners) {
    const owner = row.device?.userId
    if (typeof owner === 'string' && wanted.includes(owner)) members.add(owner)
  }

  const remaining = wanted.filter((id) => !members.has(id))
  if (remaining.length === 0) return members

  const receipts = await db.receiptBatch
    .findMany({
      where: {
        conversationId,
        readerTag: { in: remaining.map((id) => conversationScopedTag(conversationId, id)) }
      },
      select: { readerTag: true }
    })
    .catch(() => [] as Array<{ readerTag?: string }>)

  const tags = new Set(
    receipts.map((row) => row.readerTag).filter((tag): tag is string => typeof tag === 'string')
  )
  for (const userId of remaining) {
    if (tags.has(conversationScopedTag(conversationId, userId))) members.add(userId)
  }
  return members
}

export async function authorizeInitialSessionKeys(
  db: SessionKeyRelayGuardDb,
  input: {
    allowedUserIds: string[]
    initialKeysPerDevice: Record<string, unknown>
    initiatorCiphertextsPerDevice?: Record<string, unknown>
  }
): Promise<InitialSessionDecision> {
  const allowed = new Set(
    input.allowedUserIds.filter((id) => typeof id === 'string' && id.length > 0)
  )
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
      return {
        ok: false,
        status: 400,
        error: 'INVALID_INITIATOR_CIPHERTEXT: expected base64 up to 8 KB'
      }
    }
    if (entriesByDevice.size >= MAX_INITIAL_SESSION_KEYS && !entriesByDevice.has(deviceId)) {
      return {
        ok: false,
        status: 400,
        error: `too many initial keys (max ${MAX_INITIAL_SESSION_KEYS})`
      }
    }
    deviceIds.push(deviceId)
    entriesByDevice.set(deviceId, {
      deviceId,
      encryptedKey,
      initiatorCiphertexts: typeof cipher === 'string' ? cipher : null
    })
  }

  if (deviceIds.length === 0) {
    return { ok: false, status: 400, error: 'INITIAL_SESSION_EMPTY: no device keys provided' }
  }

  const devices = await db.device
    .findMany({
      where: { id: { in: deviceIds } },
      select: { id: true, userId: true }
    })
    .catch(() => [] as Array<{ id: string; userId?: string | null }>)
  const ownerByDevice = new Map(devices.map((device) => [device.id, device.userId ?? null]))

  const entries: InitialSessionEntry[] = []
  for (const entry of entriesByDevice.values()) {
    const owner = ownerByDevice.get(entry.deviceId)
    if (owner === undefined) {
      return { ok: false, status: 403, error: 'SESSION_KEY_UNKNOWN_DEVICE: device not found' }
    }
    if (owner === null || !allowed.has(owner)) {
      return {
        ok: false,
        status: 403,
        error: 'SESSION_KEY_FOREIGN_DEVICE: device owner is not in this conversation'
      }
    }
    entries.push(entry)
  }

  return { ok: true, entries }
}

export async function authorizeSessionKeyRelay(
  db: SessionKeyRelayGuardDb,
  input: { conversationId: string; callerId: string; sessionId: unknown; keys: unknown }
): Promise<RelayDecision> {
  const { conversationId, callerId } = input
  if (!conversationId) return { ok: false, status: 400, error: 'conversationId required' }
  if (
    typeof input.sessionId !== 'string' ||
    input.sessionId.length === 0 ||
    input.sessionId.length > MAX_SESSION_ID
  ) {
    return { ok: false, status: 400, error: 'invalid sessionId' }
  }

  const normalized = normalizeKeys(input.keys)
  if (!Array.isArray(normalized)) {
    return { ok: false, status: 400, error: normalized.error }
  }

  const callerProven = await provenParticipants(db, conversationId, [callerId])
  if (!callerProven.has(callerId)) {
    return {
      ok: false,
      status: 403,
      error: 'SESSION_KEY_NOT_PARTICIPANT: caller has no proof of membership in this conversation'
    }
  }

  const deviceIds = normalized.map((key) => key.deviceId)
  const devices = await db.device
    .findMany({
      where: { id: { in: deviceIds } },
      select: { id: true, userId: true }
    })
    .catch(() => [] as Array<{ id: string; userId?: string | null }>)
  const ownerByDevice = new Map(devices.map((device) => [device.id, device.userId ?? null]))

  const unknownDevice = deviceIds.find((id) => !ownerByDevice.has(id))
  if (unknownDevice !== undefined) {
    return { ok: false, status: 403, error: 'SESSION_KEY_UNKNOWN_DEVICE: device not found' }
  }

  // A write is a rotation for an existing device or the caller's own device, never a registration.
  const enrolledRows = await db.sessionKey
    .findMany({
      where: { conversationId, deviceId: { in: deviceIds } },
      select: { deviceId: true }
    })
    .catch(() => [] as Array<{ deviceId?: string }>)
  const enrolled = new Set(
    enrolledRows.map((row) => row.deviceId).filter((id): id is string => typeof id === 'string')
  )
  const notEnrolled = normalized.find(
    (key) => ownerByDevice.get(key.deviceId) !== callerId && !enrolled.has(key.deviceId)
  )
  if (notEnrolled) {
    return {
      ok: false,
      status: 403,
      error: 'SESSION_KEY_NOT_ENROLLED: device was never part of this conversation'
    }
  }

  const peerIds = Array.from(
    new Set(
      normalized
        .map((key) => ownerByDevice.get(key.deviceId) ?? '')
        .filter((owner): owner is string => owner.length > 0 && owner !== callerId)
    )
  )
  if (peerIds.length > 0) {
    const peerProven = await provenParticipants(db, conversationId, [...peerIds, callerId])
    const unprovenPeer = peerIds.find((id) => !peerProven.has(id))
    if (unprovenPeer !== undefined) {
      return {
        ok: false,
        status: 403,
        error: 'SESSION_KEY_UNKNOWN_PEER: target device owner is not a proven participant'
      }
    }
  }

  return { ok: true, keys: normalized }
}
