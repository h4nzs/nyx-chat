// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { Server, type Socket } from 'socket.io'
import type { Server as HttpServer } from 'http'
import { redisClient } from '../lib/redis.js'
import { prisma } from '../lib/prisma.js'
import { verifyAuth } from '../middleware/auth.js'
import { evaluateTokenGate } from '../utils/authGate.js'
import { isAllowedOrigin as isOriginAllowed } from '../utils/allowedOrigin.js'
import { env } from '../config.js'
import { identityTag } from '../utils/redisIdentity.js'
import { TransportOpCode } from '@nyx/shared'
import type { AuthPayload } from '../types/auth.js'
import {
  negotiateWssCapabilities,
  parseAnnouncedCapabilities,
  recordWssCapabilities
} from '../utils/transportCapability.js'
import { measureWssIngress } from '../utils/transportLatency.js'
import { MAILBOX_REALTIME_WAKE_CHANNEL } from '../utils/mailboxPush.js'
import {
  sendToUser,
  sendToDevice,
  broadcastToUsers,
  sendJsonToUser,
  checkRateLimit,
  isActiveDeviceAllowed,
  pubClient
} from '../network/redisBridge.js'
import {
  handleKeySync,
  handleWebRtcRelay,
  type RealtimeContext
} from '../network/realtimeHandlers.js'

function parseAtCookie(cookieHeader?: string): string | null {
  if (!cookieHeader) return null
  for (const part of cookieHeader.split(';')) {
    const seg = part.trim()
    if (!seg) continue
    const eq = seg.indexOf('=')
    if (eq === -1) continue
    const name = seg.slice(0, eq)
    if (name === 'at') {
      try {
        return decodeURIComponent(seg.slice(eq + 1))
      } catch {
        return seg.slice(eq + 1)
      }
    }
  }
  return null
}

const wsCtx: RealtimeContext = {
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

// A Set per `${userId}:${deviceId}` so a new socket never evicts an existing one (multi-tab).
export type SocketRegistry = Map<string, Set<Socket>>

export function registerSocketInRegistry(
  registry: SocketRegistry,
  key: string,
  socket: Socket
): void {
  let set = registry.get(key)
  if (!set) {
    set = new Set<Socket>()
    registry.set(key, set)
  }
  set.add(socket)
}

export function collectTargets(
  registry: SocketRegistry,
  userId: string,
  deviceId?: string | null
): Socket[] {
  if (deviceId) {
    const set = registry.get(`${userId}:${deviceId}`)
    return set ? [...set] : []
  }
  const prefix = `${userId}:`
  const out: Socket[] = []
  for (const [k, set] of registry) {
    if (k.startsWith(prefix)) out.push(...set)
  }
  return out
}

export function downstreamRecipients(userId: string, userIds?: string[]): string[] {
  const source = Array.isArray(userIds) && userIds.length > 0 ? userIds : [userId]
  return [...new Set(source.filter((id): id is string => typeof id === 'string' && id.length > 0))]
}

export function collectTargetsForUsers(
  registry: SocketRegistry,
  userIds: string[],
  deviceId?: string | null
): Socket[] {
  if (deviceId) {
    const out: Socket[] = []
    for (const userId of userIds) {
      const set = registry.get(`${userId}:${deviceId}`)
      if (set) out.push(...set)
    }
    return out
  }

  const wanted = new Set(userIds.filter((id) => typeof id === 'string' && id.length > 0))
  if (wanted.size === 0) return []
  const out: Socket[] = []
  for (const [key, set] of registry) {
    const sep = key.indexOf(':')
    if (sep > 0 && wanted.has(key.slice(0, sep))) out.push(...set)
  }
  return out
}

export function removeSocketFromRegistry(
  registry: SocketRegistry,
  key: string,
  socket: Socket
): void {
  const set = registry.get(key)
  if (!set) return
  set.delete(socket)
  if (set.size === 0) registry.delete(key)
}

let ioRef: Server | null = null
let downstreamSubRef: typeof redisClient | null = null

const MAILBOX_TAG_RE = /^[A-Za-z0-9_-]{43}$/
const MAX_MAILBOX_WAKE_TAGS = 256

export function parseMailboxSubscribeTags(data: unknown): string[] | null {
  if (!data || typeof data !== 'object') return null
  const raw = (data as { tags?: unknown }).tags
  if (!Array.isArray(raw) || raw.length > MAX_MAILBOX_WAKE_TAGS) return null
  const tags: string[] = []
  for (const tag of raw) {
    if (typeof tag !== 'string' || !MAILBOX_TAG_RE.test(tag)) return null
    tags.push(tag)
  }
  return [...new Set(tags)]
}

export function parseMailboxWakeTags(message: string): string[] {
  try {
    const parsed = JSON.parse(message) as { tags?: unknown }
    if (!parsed || !Array.isArray(parsed.tags)) return []
    const tags = parsed.tags.filter(
      (tag): tag is string => typeof tag === 'string' && MAILBOX_TAG_RE.test(tag)
    )
    return [...new Set(tags)]
  } catch {
    return []
  }
}

async function wssSessionAllowed(userId: string, deviceId: string): Promise<boolean> {
  return isActiveDeviceAllowed(userId, deviceId)
}

export const WSS_KEYS_SYNC_EVENTS = [
  'session:request_key',
  'session:fulfill_response',
  'group:request_key',
  'group:fulfilled_key',
  'messages:distribute_keys',
  'message:unsend',
  'message:deleted',
  'metadata:updated',
  'push:subscribe',
  'push:unsubscribe',
  'push:verify',
  'auth:request_linking_qr',
  'burner:join',
  'burner:send',
  'burner:reply',
  'burner:destroy'
] as const

export const WSS_FIXED_EVENTS = ['webrtc:secure_signal'] as const

export type WssInboundKind = 'webrtc' | 'keysync'

export interface WssInboundEntry {
  event: string
  kind: WssInboundKind
}

export function wssInboundTable(): WssInboundEntry[] {
  return [
    { event: 'webrtc:secure_signal', kind: 'webrtc' },
    ...WSS_KEYS_SYNC_EVENTS.map((event): WssInboundEntry => ({ event, kind: 'keysync' }))
  ]
}

export function wssDownstreamRoute(
  opCode: number,
  json: Record<string, unknown>
): { event: string; payload: unknown } {
  switch (opCode) {
    case TransportOpCode.CHAT_MESSAGE:
      return { event: 'message:new', payload: json }
    case TransportOpCode.KICK:
      return { event: 'force_logout', payload: json }
    case TransportOpCode.ACK:
      return { event: 'message:ack_delivered', payload: json }
    case TransportOpCode.WEBRTC_SIGNAL:
    case TransportOpCode.WEBRTC_ICE:
      return { event: 'webrtc:secure_signal', payload: json }
    default:
      return {
        event: typeof json.event === 'string' && json.event.length > 0 ? json.event : 'message:new',
        payload: json.data
      }
  }
}

export function makeGuardedOn(
  socket: Pick<Socket, 'on' | 'disconnect'>,
  onError: (event: string, err: unknown, maybeCb: unknown) => void
): (event: string, handler: (...args: unknown[]) => Promise<void>) => void {
  return (event, handler) => {
    socket.on(event, (...args: unknown[]) => {
      const maybeCb = args[args.length - 1]
      void (async () => {
        await measureWssIngress(() => handler(...args))
      })().catch((err) => {
        onError(event, err, maybeCb)
      })
    })
  }
}

export function createHandlerFailureReporter(
  socket: Pick<Socket, 'disconnect'>,
  userId: string
): (event: string, err: unknown, maybeCb: unknown) => void {
  return (event, err, maybeCb) => {
    console.error(`[WS-Gateway] Handler ${event} failed for user ${identityTag(userId)}:`, err)
    if (typeof maybeCb === 'function') {
      try {
        ;(maybeCb as (payload: unknown) => void)({ ok: false, error: 'INTERNAL_ERROR' })
      } catch {}
    }
    socket.disconnect(true)
  }
}

export function attachWssGateway(httpServer: HttpServer): void {
  const io = new Server(httpServer, {
    path: '/socket.io',
    cors: {
      origin: (origin, callback) => {
        if (
          isOriginAllowed(origin || '', {
            corsOrigin: env.corsOrigin,
            isProd: env.nodeEnv === 'production'
          })
        )
          callback(null, true)
        else {
          console.warn(`[WS-Gateway] Blocked by CORS: ${origin}`)
          callback(null, false)
        }
      },
      credentials: true
    },
    transports: ['websocket', 'polling']
  })

  const sockets: SocketRegistry = new Map()
  const tagSubscribers = new Map<string, Set<Socket>>()
  ioRef = io

  io.use((socket, next) => {
    const cookieHeader = socket.handshake.headers.cookie
    const token =
      parseAtCookie(cookieHeader) ||
      (typeof socket.handshake.auth?.token === 'string' ? socket.handshake.auth.token : undefined)
    const payload = verifyAuth(token)
    if (!payload) {
      socket.disconnect(true)
      return next(new Error('unauthorized'))
    }

    void evaluateTokenGate(payload, { redis: redisClient })
      .then(async (gate) => {
        if (!gate.ok) {
          console.warn(`[WS-Gateway] Connection rejected: ${gate.error}`)
          socket.disconnect(true)
          return next(new Error('unauthorized'))
        }
        if (!(await wssSessionAllowed(payload.id, payload.deviceId || socket.id))) {
          console.warn('[WS-Gateway] Connection rejected: inactive device')
          socket.disconnect(true)
          return next(new Error('unauthorized'))
        }
        socket.data.user = payload
        socket.data.announcedCapabilities = parseAnnouncedCapabilities(
          socket.handshake.auth?.capabilities
        )
        next()
      })
      .catch((err) => {
        console.error('[WS-Gateway] Failed to check token status:', err)
        socket.disconnect(true)
        next(new Error('unauthorized'))
      })
  })

  io.on('connection', (socket: Socket) => {
    const user = socket.data.user as AuthPayload
    const userId = user.id
    const deviceId = user.deviceId || socket.id
    const key = `${userId}:${deviceId}`
    registerSocketInRegistry(sockets, key, socket)
    const socketMailboxTags = new Set<string>()
    const clearMailboxTags = () => {
      for (const tag of socketMailboxTags) {
        const set = tagSubscribers.get(tag)
        if (!set) continue
        set.delete(socket)
        if (set.size === 0) tagSubscribers.delete(tag)
      }
      socketMailboxTags.clear()
    }

    // Must match the WT sidecar: SERVER_CAPABILITIES in @nyx/shared is the single source.
    const announced = socket.data.announcedCapabilities ?? []
    if (announced.length > 0) {
      const agreed = negotiateWssCapabilities(announced)
      socket.emit('capabilities', agreed)
      recordWssCapabilities(agreed)
    }

    socket.on('disconnect', () => {
      clearMailboxTags()
      removeSocketFromRegistry(sockets, key, socket)
    })

    const guardedOn = makeGuardedOn(socket, createHandlerFailureReporter(socket, userId))
    guardedOn('mailbox:subscribe', async (data: unknown) => {
      if (!(await wssSessionAllowed(userId, deviceId))) {
        socket.disconnect(true)
        return
      }
      const tags = parseMailboxSubscribeTags(data)
      if (tags === null) {
        socket.disconnect(true)
        return
      }
      clearMailboxTags()
      for (const tag of tags) {
        socketMailboxTags.add(tag)
        let set = tagSubscribers.get(tag)
        if (!set) {
          set = new Set<Socket>()
          tagSubscribers.set(tag, set)
        }
        set.add(socket)
      }
    })
    const webRtcHandler = async (payload: unknown) => {
      if (!(await wssSessionAllowed(userId, deviceId))) {
        socket.disconnect(true)
        return
      }
      await handleWebRtcRelay(
        wsCtx,
        userId,
        deviceId,
        (payload ?? {}) as { to?: string; type?: string; payload?: string },
        TransportOpCode.WEBRTC_SIGNAL
      )
    }

    const keySyncHandler = (event: string) => async (data: unknown, msgId?: unknown) => {
      if (!(await wssSessionAllowed(userId, deviceId))) {
        socket.disconnect(true)
        return
      }
      await handleKeySync(wsCtx, userId, deviceId, {
        event,
        msgId: typeof msgId === 'string' ? msgId : '',
        data
      })
    }
    for (const entry of wssInboundTable()) {
      switch (entry.kind) {
        case 'webrtc':
          guardedOn(entry.event, webRtcHandler)
          break
        case 'keysync':
          guardedOn(entry.event, keySyncHandler(entry.event))
          break
      }
    }
  })

  const downstreamSub = redisClient.duplicate()
  downstreamSubRef = downstreamSub
  downstreamSub.on('error', (err) => {
    console.error('❌ WSS downstream Redis error:', err instanceof Error ? err.message : err)
  })
  const dispatchMailboxWake = (message: string) => {
    const tags = parseMailboxWakeTags(message)
    if (tags.length === 0) return
    const matched = new Set<Socket>()
    for (const tag of tags) {
      const set = tagSubscribers.get(tag)
      if (set) for (const sock of set) matched.add(sock)
    }
    for (const sock of matched) {
      const sockUser = sock.data.user as AuthPayload | undefined
      if (!sockUser) continue
      void wssSessionAllowed(sockUser.id, sockUser.deviceId || sock.id)
        .then((allowed) => {
          if (!allowed) {
            sock.disconnect(true)
            return
          }
          sock.emit('mailbox:wake', {})
        })
        .catch(() => {})
    }
  }

  downstreamSub
    .connect()
    .then(async () => {
      await downstreamSub.subscribe('nyx:downstream', (message: string) => {
        void (async () => {
          try {
            const env = JSON.parse(message) as {
              user_id: string
              user_ids?: string[]
              device_id?: string | null
              op_code: number
              payload: string
            }
            const { user_id, user_ids, device_id, op_code, payload } = env
            const json = JSON.parse(Buffer.from(payload, 'base64').toString('utf-8')) as Record<
              string,
              unknown
            >

            const route = wssDownstreamRoute(op_code, json)
            const recipients = downstreamRecipients(user_id, user_ids)
            const seenSockets = new Set<string>()
            for (const sock of collectTargetsForUsers(sockets, recipients, device_id)) {
              if (seenSockets.has(sock.id)) continue
              seenSockets.add(sock.id)
              const sockUser = sock.data.user as AuthPayload | undefined
              if (!sockUser) continue
              if (!(await wssSessionAllowed(sockUser.id, sockUser.deviceId || sock.id))) {
                sock.disconnect(true)
                continue
              }
              sock.emit(route.event, route.payload)
            }
          } catch (err) {
            console.error('[WS-Gateway] Failed to process downstream message:', err)
          }
        })()
      })
      await downstreamSub.subscribe(MAILBOX_REALTIME_WAKE_CHANNEL, (message: string) => {
        dispatchMailboxWake(message)
      })
    })
    .catch((err) => console.error('[WS-Gateway] Failed to subscribe to nyx:downstream:', err))

  console.log('🔌 WebSocket fallback gateway attached at /socket.io')
}

export async function closeWssGateway(): Promise<void> {
  if (downstreamSubRef) {
    try {
      await downstreamSubRef.unsubscribe('nyx:downstream')
      await downstreamSubRef.unsubscribe(MAILBOX_REALTIME_WAKE_CHANNEL)
      await downstreamSubRef.quit()
    } catch {}
    downstreamSubRef = null
  }
  if (ioRef) {
    ioRef.disconnectSockets(true)
    ioRef.close()
    ioRef = null
    console.log('[WS-Gateway] Closed — all fallback sockets drained.')
  }
}
