// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import crypto from 'crypto'
import { CALL_RELAY_TOKEN_PATTERN } from '@nyx/shared'
import { identityTag, openIdentity, sealIdentity } from './redisIdentity.js'
import { tagCandidates } from './routingIdentity.js'

export const CALL_RELAY_TOKEN_TTL_SECONDS = 12 * 60 * 60

export const CALL_RELAY_TOKEN_BYTES = 24

const TOKEN_NAMESPACE = 'callrelay'

export { CALL_RELAY_TOKEN_PATTERN }

export const isCallRelayToken = (value: unknown): value is string =>
  typeof value === 'string' && CALL_RELAY_TOKEN_PATTERN.test(value)

export const newCallRelayToken = (): string =>
  crypto.randomBytes(CALL_RELAY_TOKEN_BYTES).toString('base64url')

export const callRelayTokenKey = (token: string): string => `${TOKEN_NAMESPACE}:tok:${token}`

export const callRelayUserKey = (userId: string): string =>
  `${TOKEN_NAMESPACE}:user:${identityTag(userId)}`

export interface CallRelayRedis {
  get(key: string): Promise<string | null>
  setEx(key: string, seconds: number, value: string): Promise<unknown>
}

export interface CallRelaySession {
  userId: string
  deviceId: string | null
}

export async function issueCallRelayToken(
  redis: CallRelayRedis,
  input: CallRelaySession
): Promise<string> {
  const token = newCallRelayToken()
  const record = JSON.stringify({
    identity: await sealIdentity(input.userId),
    deviceId: input.deviceId
  })
  await redis.setEx(callRelayTokenKey(token), CALL_RELAY_TOKEN_TTL_SECONDS, record)
  await redis.setEx(callRelayUserKey(input.userId), CALL_RELAY_TOKEN_TTL_SECONDS, token)
  return token
}

export async function currentCallRelayToken(
  redis: CallRelayRedis,
  userId: string
): Promise<string | null> {
  const token = await redis.get(callRelayUserKey(userId))
  return isCallRelayToken(token) ? token : null
}

export async function ensureCallRelayToken(
  redis: CallRelayRedis,
  input: CallRelaySession
): Promise<string> {
  const existing = await currentCallRelayToken(redis, input.userId)
  if (existing) return existing
  return issueCallRelayToken(redis, input)
}

export async function resolveCallRelayToken(
  redis: CallRelayRedis,
  token: unknown
): Promise<CallRelaySession | null> {
  if (!isCallRelayToken(token)) return null
  const raw = await redis.get(callRelayTokenKey(token))
  if (!raw) return null

  let parsed: { identity?: unknown; deviceId?: unknown }
  try {
    parsed = JSON.parse(raw) as { identity?: unknown; deviceId?: unknown }
  } catch {
    return null
  }
  if (typeof parsed.identity !== 'string') return null

  const userId = await openIdentity(parsed.identity)
  if (!userId) return null

  return {
    userId,
    deviceId: typeof parsed.deviceId === 'string' && parsed.deviceId ? parsed.deviceId : null
  }
}

export interface CallRelayUserDb {
  user: {
    findMany(args: unknown): Promise<Array<{ id: string }>>
  }
  userHiddenConversation: {
    findMany(args: unknown): Promise<Array<{ conversationId?: string; userId?: string | null }>>
  }
}

export async function knownCallPeerIds(
  db: CallRelayUserDb,
  callerId: string,
  ids: readonly string[]
): Promise<string[]> {
  if (ids.length === 0) return []
  const rows = await db.user.findMany({
    where: { id: { in: [...ids] } },
    select: { id: true }
  })
  const known = new Set(rows.map((row) => row.id))
  const requested = ids.filter((id) => known.has(id) && id !== callerId)
  if (requested.length === 0) return []

  const callerTags = await tagCandidates(callerId)
  const memberships = await db.userHiddenConversation.findMany({
    where: { userId: { in: callerTags } },
    select: { conversationId: true }
  })
  const conversationIds = Array.from(
    new Set(memberships.map((row) => row.conversationId).filter((id): id is string => !!id))
  )
  if (conversationIds.length === 0) return []

  const peerTags = await Promise.all(
    requested.map(async (id) => [id, await tagCandidates(id)] as const)
  )
  const tagToPeer = new Map<string, string>()
  for (const [peerId, tags] of peerTags) {
    for (const tag of tags) tagToPeer.set(tag, peerId)
  }
  if (tagToPeer.size === 0) return []

  const peerRows = await db.userHiddenConversation.findMany({
    where: {
      conversationId: { in: conversationIds },
      userId: { in: Array.from(tagToPeer.keys()) }
    },
    select: { userId: true }
  })
  const sharedPeers = new Set<string>()
  for (const row of peerRows) {
    const peerId = row.userId ? tagToPeer.get(row.userId) : undefined
    if (peerId) sharedPeers.add(peerId)
  }
  return requested.filter((id) => sharedPeers.has(id))
}

export function buildCallRelayEnvelope(
  fromToken: string,
  input: { type: unknown; payload: unknown }
): { from: string; type: unknown; payload: unknown } {
  return { from: fromToken, type: input.type, payload: input.payload }
}

export interface CallRelayDecision {
  target: CallRelaySession
  envelope: { from: string; type: unknown; payload: unknown }
}

export async function relayCallSignal(
  redis: CallRelayRedis,
  input: {
    fromUserId: string
    fromDeviceId: string | null
    payload: { to?: unknown; type?: unknown; payload?: unknown } | null | undefined
  }
): Promise<CallRelayDecision | null> {
  const target = await resolveCallRelayToken(redis, input.payload?.to)
  if (!target) return null

  const fromToken = await ensureCallRelayToken(redis, {
    userId: input.fromUserId,
    deviceId: input.fromDeviceId
  })
  return {
    target,
    envelope: buildCallRelayEnvelope(fromToken, {
      type: input.payload?.type,
      payload: input.payload?.payload
    })
  }
}
