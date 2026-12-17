// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { createClient, type RedisClientType } from 'redis'
import { prisma } from '../lib/prisma.js'
import { redisClient } from '../lib/redis.js'
import { sanitizeForLog } from '../utils/logger.js'

import { TransportOpCode } from '@nyx/shared'
import { createCheckRateLimit, DEVICE_CACHE_INVALIDATE_CHANNEL } from '../utils/redisResilience.js'
import { deviceInstallationTag, pepperedIdentifier } from '../utils/atRestSecrets.js'
import { identityKey, identityTag, sealIdentity } from '../utils/redisIdentity.js'
import {
  claimUpstreamFrame,
  releaseUpstreamOwner,
  startUpstreamLiveness
} from './upstreamOwnership.js'
import { handleKeySync, handleWebRtcRelay, type RealtimeContext } from './realtimeHandlers.js'
import { incCounter, RELAY_OPS, SECURITY_BLOCKS } from '../utils/metrics.js'
import { isUserBanned, type TokenGateDb } from '../utils/authGate.js'
import { leaveAllRooms, type RoomRedisClient } from '../utils/roomMembership.js'

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379'

const checkRateLimit = createCheckRateLimit(redisClient)
export { checkRateLimit }

export const pubClient: RedisClientType = createClient({ url: redisUrl })
export const subClient: RedisClientType = pubClient.duplicate()
// HAProxy closes idle Redis sockets (60s). A Redis client without an error
// listener throws an unhandled 'error' event and crashes the API process.
pubClient.on('error', (err) => console.error('❌ Redis publish client error:', err))
subClient.on('error', (err) => console.error('❌ Redis subscribe client error:', err))

export const realtimeCtx: RealtimeContext = {
  sendToUser,
  sendToDevice,
  broadcastToUsers,
  sendJsonToUser,
  checkRateLimit,
  isActiveDeviceAllowed,
  prisma,
  redisClient,
  pubClient
}

export async function connectRelayPublishClient(): Promise<void> {
  if (pubClient.listenerCount('error') === 0) {
    pubClient.on('error', (err) => console.error('❌ Redis publish client error (relay):', err))
  }
  if (!pubClient.isOpen) await pubClient.connect()
}

export async function initializeRedisBridge() {
  await Promise.all([pubClient.connect(), subClient.connect()])
  startUpstreamLiveness(redisClient)
  console.log('🌐 Redis Bridge initialized and connected.')

  await subClient.subscribe(DEVICE_CACHE_INVALIDATE_CHANNEL, (message) => {
    try {
      const data = JSON.parse(message) as { userId?: string }
      if (typeof data.userId === 'string' && data.userId) {
        invalidateLocalActiveDeviceCache(data.userId)
      }
    } catch (e) {
      console.error('[RedisBridge] Invalid invalidation payload:', e)
    }
  })

  await subClient.pSubscribe('nyx:upstream:*', async (message, channel) => {
    try {
      const opCode = parseInt(channel.split(':').pop() || '0', 10)
      const data = JSON.parse(message) as {
        user_id: string
        device_id: string
        op_code: number
        payload: string
        msgId?: string
      }

      // Every worker gets the same `nyx:upstream:*` copy, so one frame must be
      // claimed by exactly one worker or it runs N times.
      if (typeof data.device_id === 'string' && data.device_id) {
        if (!(await claimUpstreamFrame(redisClient, data.device_id))) {
          incCounter(RELAY_OPS, { op: relayOpLabel(opCode), result: 'skipped' })
          return
        }
      }

      await handleUpstreamMessage(data.user_id, data.device_id, opCode, data.payload)
    } catch {
      incCounter(RELAY_OPS, { op: relayOpLabel(channel), result: 'error' })
      console.error(
        `[RedisBridge] Failed to process upstream message (op ${relayOpLabel(channel)})`
      )
    }
  })
}

export async function sendToUser(
  targetUserId: string,
  opCode: TransportOpCode,
  base64Payload: string,
  isDatagram = false,
  deviceId?: string
) {
  const downstreamPayload = {
    user_id: targetUserId,
    device_id: deviceId,
    op_code: opCode,
    is_datagram: isDatagram,
    payload: base64Payload
  }
  await pubClient.publish('nyx:downstream', JSON.stringify(downstreamPayload))
}

export async function sendToDevice(
  targetUserId: string,
  targetDeviceId: string,
  opCode: TransportOpCode,
  base64Payload: string,
  isDatagram = false
) {
  await sendToUser(targetUserId, opCode, base64Payload, isDatagram, targetDeviceId)
}

export async function emitEventToUser(
  userId: string,
  event: string,
  data: unknown,
  deviceId?: string
) {
  await sendJsonToUser(userId, TransportOpCode.KEY_SYNC, { event, data }, false, deviceId)
}

export async function emitEventToUsers(userIds: string[], event: string, data: unknown) {
  await broadcastToUsers(userIds, TransportOpCode.KEY_SYNC, { event, data })
}

export async function sendJsonToUser(
  targetUserId: string,
  opCode: TransportOpCode,
  data: unknown,
  isDatagram = false,
  deviceId?: string
) {
  const base64 = Buffer.from(JSON.stringify(data)).toString('base64')
  await sendToUser(targetUserId, opCode, base64, isDatagram, deviceId)
}

export async function broadcastToUsers(userIds: string[], opCode: TransportOpCode, data: unknown) {
  const recipients = [
    ...new Set(userIds.filter((id): id is string => typeof id === 'string' && id.length > 0))
  ]
  if (recipients.length === 0) return
  if (recipients.length === 1) {
    await sendJsonToUser(recipients[0]!, opCode, data)
    return
  }

  const base64 = Buffer.from(JSON.stringify(data)).toString('base64')
  await pubClient.publish(
    'nyx:downstream',
    JSON.stringify({
      user_id: recipients[0],
      user_ids: recipients,
      op_code: opCode,
      is_datagram: false,
      payload: base64
    })
  )
}

// Single-active-device verdicts, cached 60 s per user and cleared in every
// process when login/logout rewrites `active_device`.
const activeDeviceCache = new Map<string, { deviceId: string; expiresAt: number }>()

export function invalidateLocalActiveDeviceCache(userId: string): void {
  activeDeviceCache.delete(userId)
}

export function clearLocalActiveDeviceCache(): void {
  activeDeviceCache.clear()
}

export async function isActiveDeviceAllowed(userId: string, deviceId: string): Promise<boolean> {
  return isActiveDeviceAllowedWith((key) => redisClient.get(key), userId, deviceId)
}

export async function isActiveDeviceAllowedWith(
  readActiveDevice: (key: string) => Promise<string | null>,
  userId: string,
  deviceId: string
): Promise<boolean> {
  const now = Date.now()
  const cached = activeDeviceCache.get(userId)
  if (cached && cached.expiresAt > now) {
    return cached.deviceId === '' || cached.deviceId === deviceId
  }

  let active: string | null
  try {
    active = await readActiveDevice(identityKey('active_device', userId))
  } catch {
    // A failed read is a rejection and is never cached: this is a security
    // control, so a kicked device must not pass once Redis recovers.
    console.warn(
      '[Security] Active-device lookup failed — rejecting the device (fail-closed, no cache):',
      identityTag(userId)
    )
    return false
  }

  activeDeviceCache.set(userId, { deviceId: active ?? '', expiresAt: now + 60000 })
  return !active || active === deviceId
}

function relayOpLabel(opCode: number | string): string {
  const numeric =
    typeof opCode === 'number'
      ? opCode
      : Number.parseInt(String(opCode).split(':').pop() || '0', 10)
  return `0x${Number.isFinite(numeric) ? numeric.toString(16) : 'unknown'}`
}

async function handleUpstreamMessage(
  userId: string,
  deviceId: string,
  opCode: number,
  base64Payload: string
) {
  const buffer = Buffer.from(base64Payload, 'base64')
  const payloadStr = buffer.toString('utf-8')
  let payload: Record<string, unknown>

  try {
    payload = JSON.parse(payloadStr) as Record<string, unknown>
  } catch {
    payload = { raw: payloadStr }
  }

  const msgId = typeof payload?.msgId === 'string' ? payload.msgId : undefined

  // The WT path never passes `requireAuth`, so the ban and active-device gates
  // must run here for every data opcode, not only at login.
  if (opCode !== 0x00 && opCode !== 99) {
    const allowed = await isActiveDeviceAllowed(userId, deviceId)
    if (!allowed) {
      incCounter(SECURITY_BLOCKS, { op: relayOpLabel(opCode), reason: 'device_inactive' })
      incCounter(RELAY_OPS, { op: relayOpLabel(opCode), result: 'blocked' })
      console.warn(
        `[Security] Blocked opcode ${opCode} from non-active device ${sanitizeForLog(deviceId)} (user ${identityTag(userId)})`
      )
      return
    }

    if (
      (await isUserBanned({ redis: redisClient, db: prisma as unknown as TokenGateDb }, userId))
        .banned
    ) {
      incCounter(SECURITY_BLOCKS, { op: relayOpLabel(opCode), reason: 'banned' })
      incCounter(RELAY_OPS, { op: relayOpLabel(opCode), result: 'blocked' })
      console.warn(
        `[Security] Blocked opcode ${opCode} from banned user (user ${identityTag(userId)})`
      )
      return
    }

    incCounter(RELAY_OPS, { op: relayOpLabel(opCode), result: 'accepted' })
  }

  switch (opCode) {
    case TransportOpCode.WEBRTC_SIGNAL:
      await handleWebRtcRelay(
        realtimeCtx,
        userId,
        deviceId,
        payload as { to?: string; type?: string; payload?: string },
        TransportOpCode.WEBRTC_SIGNAL
      )
      break
    case TransportOpCode.WEBRTC_ICE:
      await handleWebRtcRelay(
        realtimeCtx,
        userId,
        deviceId,
        payload as { to?: string; type?: string; payload?: string },
        TransportOpCode.WEBRTC_ICE
      )
      break
    case TransportOpCode.KEY_SYNC:
      await handleKeySync(
        realtimeCtx,
        userId,
        deviceId,
        payload as { event: string; msgId: string; data: Record<string, unknown> },
        msgId
      )
      break
    case 99:
      await handleDisconnect(userId, deviceId)
      break
    case 0x00:
      try {
        let authData: { identity?: { fingerprint: string; installationId: string } } = {}
        try {
          const parsed = JSON.parse(payloadStr) as unknown
          if (typeof parsed === 'object' && parsed !== null && 'identity' in parsed) {
            authData = parsed as { identity?: { fingerprint: string; installationId: string } }
          }
        } catch {}

        const activeDeviceId = await redisClient.get(identityKey('active_device', userId))

        if (activeDeviceId && activeDeviceId !== deviceId) {
          incCounter(SECURITY_BLOCKS, { op: relayOpLabel(opCode), reason: 'session_revoked' })
          console.warn(
            `[Security-L1] Revoked device ${deviceId} (User ${identityTag(userId)}) tried to connect. Kicking...`
          )
          const kickPayload = Buffer.from(
            JSON.stringify({
              reason: 'SESSION_REVOKED',
              deviceId,
              message: 'You have been logged in from another device.'
            })
          ).toString('base64')
          await sendToDevice(userId, deviceId, TransportOpCode.KICK, kickPayload)
          return
        }

        const device = await prisma.device.findUnique({
          where: { id: deviceId },
          select: { fingerprint: true, installationTag: true }
        })

        if (device && device.fingerprint) {
          if (!authData.identity) {
            incCounter(SECURITY_BLOCKS, { op: relayOpLabel(opCode), reason: 'identity_missing' })
            console.warn(
              `[Security-L2] Missing identity payload from device ${deviceId} (User ${identityTag(userId)}). Kicking...`
            )
            const kickPayload = Buffer.from(
              JSON.stringify({
                reason: 'HARDWARE_MISMATCH',
                deviceId,
                message: 'Security Alert: Incomplete device identity. Please login again.'
              })
            ).toString('base64')
            await sendToDevice(userId, deviceId, TransportOpCode.KICK, kickPayload)
            return
          }

          const isFingerprintMatch =
            device.fingerprint === pepperedIdentifier(authData.identity.fingerprint)
          const isAnchorMatch =
            !!device.installationTag &&
            !!authData.identity.installationId &&
            device.installationTag === deviceInstallationTag(authData.identity.installationId)

          if (!isFingerprintMatch && !isAnchorMatch) {
            incCounter(SECURITY_BLOCKS, { op: relayOpLabel(opCode), reason: 'hardware_mismatch' })
            console.warn(
              `[Security-L2] Hardware mismatch for device ${deviceId} (User ${identityTag(userId)}). Possible session cloning. Kicking...`
            )
            const kickPayload = Buffer.from(
              JSON.stringify({
                reason: 'HARDWARE_MISMATCH',
                deviceId,
                message: 'Security Alert: Device identity mismatch. Please login again.'
              })
            ).toString('base64')
            await sendToDevice(userId, deviceId, TransportOpCode.KICK, kickPayload)
            return
          }
        }
      } catch (err) {
        console.error('[Security] Failed to verify session binding:', err)
      }
      break
    default:
      incCounter(RELAY_OPS, { op: relayOpLabel(opCode), result: 'unhandled' })
      console.warn(`⚠️ Unhandled OpCode: 0x${opCode.toString(16)} from user ${identityTag(userId)}`)
  }
}

async function handleDisconnect(userId: string, deviceId?: string) {
  try {
    const sealedMember = await sealIdentity(userId)
    await leaveAllRooms(pubClient as unknown as RoomRedisClient, {
      sealedMember,
      memberTag: identityTag(userId)
    })
  } catch (e) {
    console.error('[RedisBridge] Room cleanup error:', e)
  }

  if (deviceId) await releaseUpstreamOwner(redisClient, deviceId)
}
