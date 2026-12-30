// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { EventEmitter } from 'eventemitter3'
import { io, type Socket } from 'socket.io-client'
import {
  CLIENT_CAPABILITIES,
  TRANSPORT_PROTOCOL_VERSION,
  encodeTransportHello,
  negotiateCapabilities,
  parseTransportHello,
  sanitizeCapabilityList,
  TransportOpCode
} from '@nyx/shared'
import type { MainToTransportWorker, TransportWorkerToMain, BinaryPayload } from '@nyx/shared'
import { decideTransportMode, OUTGOING_OPCODE_MAP, resolveRelayOrigin } from './transportMode'
import { classifyKickPayload } from './forceLogout'
import { advertisedCapabilities } from './spqrNegotiation'
import { advertisedPqCapabilities } from './pqCapability'
import { resolveChaffProfile } from './chaff'
import { useAuthStore } from '../store/auth'

import type { User, Conversation } from '@nyx/shared'
import { createLogger } from './logger'

const logger = createLogger('lib/transportClient')

const ANNOUNCED_CLIENT_CAPABILITIES: string[] = [
  CLIENT_CAPABILITIES.HELLO_V1,
  CLIENT_CAPABILITIES.RECEIPT_BATCHES,
  // Advertise only what this client understands: the server picks payload formats from this list.
  ...advertisedCapabilities(),
  ...advertisedPqCapabilities()
]
const HELLO_ACK_TIMEOUT_MS = 5000

let negotiatedCapabilities: string[] = []
let negotiatedProtocolVersion = 0
let capabilityNegotiationDone = false

export const getNegotiatedCapabilities = (): string[] => negotiatedCapabilities

export const hasTransportCapability = (capability: string): boolean =>
  negotiatedCapabilities.includes(capability)

export const getNegotiatedProtocolVersion = (): number => negotiatedProtocolVersion

export const isCapabilityNegotiationDone = (): boolean => capabilityNegotiationDone

function resetCapabilityState(done: boolean): void {
  negotiatedCapabilities = []
  negotiatedProtocolVersion = 0
  capabilityNegotiationDone = done
}

type TransportEvents = {
  connect: []
  disconnect: [reason: string]
  capabilities: [capabilities: string[]]

  'message:new': [payload: BinaryPayload]
  'message:deleted': [data: { conversationId: string; id: string }]
  'message:deleted_remotely': [
    data: { conversationId: string; messageId: string; deletedBy?: string }
  ]
  'message:deleted_batch': [data: { conversationId: string; messageIds: string[] }]
  'message:viewed': [data: { conversationId: string; messageId: string }]
  'receipt:batch': [
    data: { conversationId: string; id: string; ciphertext: string; createdAt: string }
  ]

  'conversation:new': [conversation: Conversation]
  'conversation:updated': [data: Partial<Conversation> & { id: string }]
  'conversation:deleted': [data: { id: string; reason?: 'removed' | 'hidden' }]
  'conversation:participant_removed': [data: { conversationId: string; userId: string }]
  'group:participants_changed': [data: { conversationId: string }]

  'user:updated': [user: Partial<User>]

  'webrtc:signal': [payload: BinaryPayload]

  force_logout: [data: { jti?: string; deviceId?: string; reason?: string }]
  'auth:banned': [data: { reason: string }]

  'session:request_key': [
    data: {
      conversationId: string
      sessionId: string
      requesterId: string
      requesterPqPublicKey?: string
      requesterDeviceId?: string
    }
  ]
  'session:new_key': [
    data: {
      conversationId: string
      sessionId?: string
      encryptedKey: string
      type?: 'GROUP_KEY' | 'SESSION_KEY'
      senderId?: string
      senderDeviceKey?: string
      senderSigningKeyV2?: string
      drHeader?: unknown
    }
  ]
  'group:fulfill_key_request': [
    data: {
      conversationId: string
      requesterId: string
      requesterPqPublicKey?: string
      requesterDeviceId?: string
    }
  ]
  'group:key_request_failed': [data: { conversationId: string; reason: string }]
  'session:request_key_failed': [data: { sessionId: string; targetId: string; reason: string }]
  'handshake:completed': [success: boolean, error?: string]
  connect_error: [message: string]

  'burner:receive': [payload: { roomId?: string; ciphertext: string }]
  'burner:terminated': [payload: { roomId: string }]

  [event: string]: unknown[]
}

export class NyxWebTransportClient extends EventEmitter<TransportEvents> {
  private worker: Worker
  public connected: boolean = false
  public get connecting(): boolean {
    return this.mode === 'wt' && this.wtConnecting
  }
  private pendingAcks = new Map<
    string,
    {
      resolve: (val: unknown) => void
      reject: (err: unknown) => void
      startedAt: number
      timeoutId: ReturnType<typeof setTimeout>
    }
  >()

  private offlineQueue: MainToTransportWorker[] = []

  private mode: 'wt' | 'wss' = (() => {
    if (import.meta.env.VITE_FORCE_WSS === '1') return 'wss'
    if (!import.meta.env.DEV) return 'wt'
    try {
      return globalThis.localStorage?.getItem('nyx_force_wss') === '1' ? 'wss' : 'wt'
    } catch {
      return 'wt'
    }
  })()
  private wtFailCount = 0
  private readonly WT_MAX_FAILS = 2
  private readonly WT_TIMEOUT_MS = 8000
  private wtConnectTimer: ReturnType<typeof setTimeout> | null = null
  private wtConnecting = false
  private lastWtGeneration = 0
  private intentionalDisconnect = false
  private lastConnectParams: { url: string; token: string; certificateHash?: string } = {
    url: '',
    token: ''
  }
  private connectedAt = 0
  private wtStableTimer: ReturnType<typeof setTimeout> | null = null
  private readonly WT_REJECT_GRACE_MS = 15000
  private readonly WT_STABLE_MS = 15000
  private socket: Socket | null = null
  private wssOfflineQueue: { opCode: TransportOpCode; payload: BinaryPayload }[] = []
  private silentNoopOpcodes = new Set<TransportOpCode>()
  private helloTimer: ReturnType<typeof setTimeout> | null = null

  constructor() {
    super()
    this.worker = new Worker(new URL('../workers/transport.worker.ts', import.meta.url), {
      type: 'module'
    })
    this.worker.onmessage = this.handleWorkerMessage.bind(this)

    if (typeof document !== 'undefined') {
      this.applyChaffProfile()
      document.addEventListener('visibilitychange', () => this.applyChaffProfile())
    }

    this.on('connect', () => {
      this.applyChaffProfile()
      if (this.mode === 'wss') {
        while (this.wssOfflineQueue.length > 0) {
          const m = this.wssOfflineQueue.shift()
          if (m) this.routeOutgoingWss(m.opCode, m.payload)
        }
      } else {
        while (this.offlineQueue.length > 0) {
          const msg = this.offlineQueue.shift()
          if (msg) {
            const transferables =
              'payload' in msg && msg.payload instanceof Uint8Array ? [msg.payload.buffer] : []
            this.worker.postMessage(msg, transferables)
          }
        }
      }
    })
  }

  public async connect(url: string, token: string, certificateHash?: string): Promise<void> {
    if (this.mode === 'wss') {
      this.connectWss()
      return
    }
    if (!resolveTransportUrl(url)) {
      logger.info(
        '[Transport] VITE_TRANSPORT_URL is not set (and VITE_API_URL is relative) — ' +
          'WebTransport skipped, using WebSocket.'
      )
      this.mode = 'wss'
      this.connectWss()
      return
    }
    await this.connectWt(url, token, certificateHash)
  }

  private async connectWt(url: string, token: string, certificateHash?: string): Promise<void> {
    if (this.wtConnecting) return
    if (this.connected && this.mode === 'wt' && !this.intentionalDisconnect) return
    this.lastConnectParams = { url, token, certificateHash }
    this.wtConnecting = true
    const rawUrl = resolveTransportUrl(url)!

    let finalUrlWithTicket = rawUrl
    try {
      const { api } = await import('./api')
      const { ticket } = await api<{ ticket: string }>('/api/auth/transport-ticket')

      const urlObj = new URL(rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`)
      urlObj.searchParams.set('ticket', ticket)
      finalUrlWithTicket = urlObj.toString()
    } catch (e) {
      logger.warn(
        '[Transport] Could not fetch connection ticket, falling back to pure Token Auth:',
        e
      )
    }

    let finalUrl = finalUrlWithTicket
    if (!finalUrl.startsWith('https://') && !finalUrl.startsWith('http://')) {
      finalUrl = 'https://' + finalUrl
    } else if (finalUrl.startsWith('http://')) {
      finalUrl = finalUrl.replace('http://', 'https://')
    }

    const hash = certificateHash || import.meta.env.VITE_TRANSPORT_CERT_HASH

    let deviceIdentity: string | undefined = undefined
    try {
      const { getFullDeviceIdentity } = await import('../utils/fingerprint')
      const identity = await getFullDeviceIdentity()
      deviceIdentity = JSON.stringify(identity)
    } catch (e) {
      logger.warn('[Transport] Could not generate device identity:', e)
    }

    this.worker.postMessage({
      type: 'CONNECT',
      url: finalUrl,
      token,
      certificateHash: hash,
      deviceIdentity
    } satisfies MainToTransportWorker)

    this.clearWtTimer()
    this.wtConnectTimer = setTimeout(() => {
      this.handleWtFailure()
    }, this.WT_TIMEOUT_MS)
  }

  private connectWss(): void {
    this.drainWtQueueToWss()

    if (this.socket) return

    const origin = this.resolveWssOrigin()
    const rawTransports = String(import.meta.env.VITE_WSS_TRANSPORTS ?? 'websocket,polling')
      .split(',')
      .map((t) => t.trim())
      .filter((t): t is 'websocket' | 'polling' => t === 'websocket' || t === 'polling')
    const socket = io(origin, {
      withCredentials: true,
      transports: rawTransports.length > 0 ? rawTransports : ['websocket', 'polling'],
      path: '/socket.io',
      reconnection: true,
      auth: (cb) =>
        cb({
          token: useAuthStore.getState().accessToken || undefined,
          capabilities: ANNOUNCED_CLIENT_CAPABILITIES
        })
    })
    this.socket = socket

    socket.on('connect', () => {
      this.connected = true
      this.startWssCapabilityNegotiation()
      this.emit('connect')
    })

    socket.on('capabilities', (caps: unknown) => {
      const parsed = sanitizeCapabilityList(caps)
      if (!parsed) {
        logger.warn('[Transport] Invalid WSS capability reply — ignored (legacy mode).')
        return
      }
      this.finishCapabilityNegotiation(
        negotiateCapabilities(ANNOUNCED_CLIENT_CAPABILITIES, parsed),
        'wss'
      )
    })

    socket.on('disconnect', (reason: string) => {
      this.connected = false
      this.emit('disconnect', reason)
    })

    socket.on('connect_error', (err: Error) => {
      const message = err?.message || 'connect_error'
      logger.warn(`[Transport] WebSocket rejected by the gateway: ${message}`)
      this.emit('connect_error', message)
    })

    socket.onAny((eventName: string, ...args: any[]) => {
      if (eventName === 'connect' || eventName === 'disconnect') return
      if (eventName === 'capabilities') return
      this.handleIncomingWss(eventName, args[0])
    })
  }

  private applyChaffProfile(maximum = false): void {
    const profile = resolveChaffProfile({
      visible: typeof document === 'undefined' || document.visibilityState === 'visible',
      maximum
    })
    this.worker.postMessage({ type: 'CHAFF_CONFIG', ...profile } satisfies MainToTransportWorker)
  }

  public disconnect(): void {
    this.clearWtTimer()
    if (this.wtStableTimer) {
      clearTimeout(this.wtStableTimer)
      this.wtStableTimer = null
    }
    this.wtConnecting = false
    if (this.mode === 'wss' && this.socket) {
      this.socket.disconnect()
      this.socket = null
      return
    }
    this.intentionalDisconnect = true
    this.worker.postMessage({ type: 'DISCONNECT' } satisfies MainToTransportWorker)
  }

  // A stale generation is a message from a previous connection; it must not flip current state.
  private handleWorkerMessage(event: MessageEvent<TransportWorkerToMain>): void {
    const data = event.data
    switch (data.type) {
      case 'CONNECTED': {
        const generation = data.generation
        if (generation !== undefined) {
          if (generation < this.lastWtGeneration) break
          this.lastWtGeneration = generation
        }
        if (this.mode === 'wss') break
        this.intentionalDisconnect = false
        this.clearWtTimer()
        this.wtConnecting = false
        this.connected = true
        this.connectedAt = Date.now()
        if (this.wtStableTimer) clearTimeout(this.wtStableTimer)
        this.wtStableTimer = setTimeout(() => {
          this.wtStableTimer = null
          this.wtFailCount = 0
        }, this.WT_STABLE_MS)
        this.sendCapabilityHello()
        this.emit('connect')
        break
      }
      case 'DISCONNECTED': {
        const generation = data.generation
        if (generation !== undefined) {
          if (generation < this.lastWtGeneration) break
          this.lastWtGeneration = generation
        }
        if (this.mode === 'wss') break
        this.connected = false
        this.clearHelloTimer()
        resetCapabilityState(false)
        this.emit('disconnect', data.reason)
        if (this.intentionalDisconnect) {
          this.intentionalDisconnect = false
          break
        }
        if (this.wtConnecting || this.wasRecentlyConnected()) {
          this.handleWtFailure()
        }
        break
      }
      case 'ERROR': {
        const generation = data.generation
        if (generation !== undefined) {
          if (generation < this.lastWtGeneration) break
          this.lastWtGeneration = generation
        }
        if (this.mode === 'wss') break
        logger.error('Transport Worker Error:', data.error)
        if (this.wtConnecting || this.wasRecentlyConnected()) {
          this.handleWtFailure()
        }
        break
      }
      case 'DATA_RECEIVED':
        this.routeOpCode(data.opCode, data.payload)
        break
      case 'HANDSHAKE_COMPLETED':
        this.emit('handshake:completed', data.success, data.error)
        break
    }
  }

  private routeOpCode(opCode: TransportOpCode, payload: BinaryPayload): void {
    switch (opCode) {
      case TransportOpCode.CHAT_MESSAGE:
        this.emit('message:new', payload)
        break
      case TransportOpCode.WEBRTC_SIGNAL:
      case TransportOpCode.WEBRTC_ICE:
        this.emit('webrtc:signal', payload)
        break
      case TransportOpCode.ACK:
        this.handleAck(payload)
        break
      case TransportOpCode.HELLO:
        this.handleCapabilityHelloReply(payload)
        break
      case TransportOpCode.KICK: {
        let json: Record<string, unknown> = {}
        try {
          const parsedJson = JSON.parse(new TextDecoder().decode(payload)) as unknown
          if (typeof parsedJson === 'object' && parsedJson !== null && !Array.isArray(parsedJson)) {
            json = parsedJson as Record<string, unknown>
          }
        } catch {
          json = {}
        }

        let currentDeviceId: string | null = null
        try {
          const userJson = localStorage.getItem('user')
          const parsedUser = userJson ? (JSON.parse(userJson) as unknown) : null
          currentDeviceId =
            typeof parsedUser === 'object' && parsedUser !== null && 'deviceId' in parsedUser
              ? ((parsedUser as Record<string, unknown>).deviceId as string | null)
              : localStorage.getItem('deviceId')
        } catch {
          currentDeviceId = localStorage.getItem('deviceId')
        }

        const disposition = classifyKickPayload(json, currentDeviceId)
        if (disposition.action === 'ignore') {
          logger.info('Ignored kick for different device ID:', disposition.deviceId)
        } else if (disposition.action === 'auth_banned') {
          this.emit('auth:banned', { reason: disposition.reason })
        } else {
          this.emit('force_logout', disposition.payload)
        }
        break
      }
      default:
        try {
          const json = JSON.parse(new TextDecoder().decode(payload))
          if (json && json.event) {
            this.emit(json.event, json.data)
          }
        } catch {}
        break
    }
  }

  private sendCapabilityHello(): void {
    this.clearHelloTimer()
    resetCapabilityState(false)
    if (this.mode !== 'wt' || !this.connected) {
      resetCapabilityState(true)
      return
    }
    try {
      const payload = encodeTransportHello({
        v: TRANSPORT_PROTOCOL_VERSION,
        caps: ANNOUNCED_CLIENT_CAPABILITIES
      })
      const message: MainToTransportWorker = { type: 'CAPABILITY_HELLO', payload }
      this.worker.postMessage(message, [payload.buffer])
    } catch (e) {
      logger.warn('[Transport] Failed to send capability HELLO:', e)
    }
    this.helloTimer = setTimeout(() => {
      this.helloTimer = null
      resetCapabilityState(true)
      logger.info('[Transport] No HELLO reply — running in legacy mode (no capabilities).')
      this.emit('capabilities', [])
    }, HELLO_ACK_TIMEOUT_MS)
  }

  private startWssCapabilityNegotiation(): void {
    this.clearHelloTimer()
    resetCapabilityState(false)
    this.helloTimer = setTimeout(() => {
      this.helloTimer = null
      logger.info(
        '[Transport] WSS gateway did not reply with capabilities — running in legacy mode (no capabilities).'
      )
      this.finishCapabilityNegotiation([], 'wss')
    }, HELLO_ACK_TIMEOUT_MS)
  }

  private finishCapabilityNegotiation(agreed: string[], source: 'wt' | 'wss'): void {
    negotiatedCapabilities = agreed
    capabilityNegotiationDone = true
    this.clearHelloTimer()
    const protocol = negotiatedProtocolVersion > 0 ? ` protocol v${negotiatedProtocolVersion}` : ''
    logger.info(
      `[Transport] Kapabilitas ${source}${protocol} dinegosiasikan: ${agreed.length > 0 ? agreed.join(', ') : '—'}`
    )
    this.emit('capabilities', agreed)
  }

  private handleCapabilityHelloReply(payload: BinaryPayload): void {
    const parsed = parseTransportHello(payload)
    if (!parsed) {
      logger.warn('[Transport] Invalid HELLO reply — ignored (legacy mode).')
      return
    }
    const agreed = negotiateCapabilities(ANNOUNCED_CLIENT_CAPABILITIES, parsed.caps)
    negotiatedProtocolVersion = parsed.v
    this.finishCapabilityNegotiation(agreed, 'wt')
  }

  private clearHelloTimer(): void {
    if (this.helloTimer !== null) {
      clearTimeout(this.helloTimer)
      this.helloTimer = null
    }
  }

  private handleAck(payload: BinaryPayload) {
    try {
      const parsedJson = JSON.parse(new TextDecoder().decode(payload)) as unknown
      const json =
        typeof parsedJson === 'object' && parsedJson !== null
          ? (parsedJson as Record<string, unknown>)
          : null
      if (
        json &&
        json.msgId &&
        typeof json.msgId === 'string' &&
        this.pendingAcks.has(json.msgId)
      ) {
        const p = this.pendingAcks.get(json.msgId)!
        clearTimeout(p.timeoutId)
        if (import.meta.env.DEV) {
          const duration = performance.now() - p.startedAt
          logger.debug(`[perf:transport] ack ${json.msgId}: ${duration.toFixed(1)}ms`)
        }
        p.resolve(json.data)
        this.pendingAcks.delete(json.msgId)
      }
    } catch {}
  }

  private clearWtTimer(): void {
    if (this.wtConnectTimer !== null) {
      clearTimeout(this.wtConnectTimer)
      this.wtConnectTimer = null
    }
  }

  private wasRecentlyConnected(): boolean {
    return this.connectedAt > 0 && Date.now() - this.connectedAt < this.WT_REJECT_GRACE_MS
  }

  private handleWtFailure(): void {
    this.clearWtTimer()
    this.wtConnecting = false
    this.wtFailCount += 1

    const decision = decideTransportMode({
      currentMode: this.mode,
      wtFailCount: this.wtFailCount,
      wtMaxFails: this.WT_MAX_FAILS
    })

    if (decision.shouldSwitchToWss) {
      logger.info(
        `[Transport] WebTransport failed ${this.wtFailCount} times in a row, switching to the WebSocket fallback.`
      )
      if (import.meta.env.DEV) {
        logger.info(
          `[Transport] DEV: check VITE_TRANSPORT_CERT_HASH against the hash printed by the sidecar ` +
            `(local certificate valid for 10 days; the sidecar rotates and prints a new hash when it expires).`
        )
      }
      this.mode = 'wss'
      this.connectWss()
    } else if (decision.shouldRetryWt) {
      logger.info(`[Transport] WebTransport attempt ${this.wtFailCount} failed, retrying...`)
      void this.connectWt(
        this.lastConnectParams.url,
        this.lastConnectParams.token,
        this.lastConnectParams.certificateHash
      )
    }
  }

  private resolveWssOrigin(): string {
    const relay = String(import.meta.env.VITE_WSS_URL ?? '')
      .trim()
      .replace(/\/$/, '')
    return relay || this.resolveApiOrigin()
  }

  private resolveApiOrigin(): string {
    return resolveRelayOrigin(
      import.meta.env.VITE_API_URL as string | undefined,
      import.meta.env.DEV,
      typeof window !== 'undefined' ? window.location.origin : undefined
    )
  }

  private drainWtQueueToWss(): void {
    while (this.offlineQueue.length > 0) {
      const msg = this.offlineQueue.shift()
      if (!msg || !('payload' in msg) || !(msg.payload instanceof Uint8Array)) continue
      if (msg.type === 'SEND_STREAM' || msg.type === 'SEND_DATAGRAM') {
        this.wssOfflineQueue.push({ opCode: msg.opCode, payload: msg.payload })
      }
    }
  }

  private handleIncomingWss(eventName: string, data: unknown): void {
    if (eventName === 'message:new') {
      this.routeOpCode(TransportOpCode.CHAT_MESSAGE, this.encodeJson(data))
    } else if (eventName === 'webrtc:secure_signal') {
      this.routeOpCode(TransportOpCode.WEBRTC_SIGNAL, this.encodeJson(data))
    } else if (eventName === 'message:ack_delivered') {
      this.handleAck(this.encodeJson(data))
    } else {
      this.emit(eventName, data)
    }
  }

  private encodeJson(data: unknown): Uint8Array {
    return new TextEncoder().encode(JSON.stringify(data ?? null))
  }

  private decodeJson(payload: BinaryPayload): unknown {
    try {
      return JSON.parse(new TextDecoder().decode(payload))
    } catch {
      return null
    }
  }

  private routeOutgoingWss(opCode: TransportOpCode, payload: BinaryPayload): void {
    if (!this.socket) return
    const mapping = OUTGOING_OPCODE_MAP[opCode]
    switch (mapping.kind) {
      case 'fixed':
        this.socket.emit(mapping.event, this.decodeJson(payload))
        break
      case 'derived': {
        const json = this.decodeJson(payload) as {
          event?: string
          data?: unknown
          msgId?: string
        } | null
        if (json && typeof json.event === 'string') {
          this.socket.emit(
            json.event,
            json.data,
            typeof json.msgId === 'string' ? json.msgId : undefined
          )
        }
        break
      }
      case 'noop':
        if (!this.silentNoopOpcodes.has(opCode)) {
          this.silentNoopOpcodes.add(opCode)
          logger.info(
            `[Transport] WebSocket fallback: opCode 0x${opCode.toString(16)} is not supported, ignored.`
          )
        }
        break
    }
  }

  public sendStream(opCode: TransportOpCode, payload: BinaryPayload): void {
    if (this.mode === 'wss') {
      if (!this.connected || !this.socket) {
        this.wssOfflineQueue.push({ opCode, payload })
      } else {
        this.routeOutgoingWss(opCode, payload)
      }
      return
    }
    const message: MainToTransportWorker = { type: 'SEND_STREAM', opCode, payload }
    if (!this.connected) {
      this.offlineQueue.push(message)
    } else {
      this.worker.postMessage(message, [payload.buffer])
    }
  }

  public sendDatagram(opCode: TransportOpCode, payload: BinaryPayload): void {
    if (this.mode === 'wss') {
      if (!this.connected || !this.socket) {
        this.wssOfflineQueue.push({ opCode, payload })
      } else {
        this.routeOutgoingWss(opCode, payload)
      }
      return
    }
    const message: MainToTransportWorker = { type: 'SEND_DATAGRAM', opCode, payload }
    if (!this.connected) {
      this.offlineQueue.push(message)
    } else {
      this.worker.postMessage(message, [payload.buffer])
    }
  }

  public startHandshake(payload: BinaryPayload): void {
    if (this.mode === 'wss') {
      return
    }
    const message: MainToTransportWorker = { type: 'START_HANDSHAKE', payload }
    if (!this.connected) {
      this.offlineQueue.push(message)
    } else {
      this.worker.postMessage(message, [payload.buffer])
    }
  }

  public sendJsonStream(opCode: TransportOpCode, payload: unknown): void {
    const buffer = new TextEncoder().encode(JSON.stringify(payload))
    this.sendStream(opCode, buffer)
  }

  public sendJsonDatagram(opCode: TransportOpCode, payload: unknown): void {
    const buffer = new TextEncoder().encode(JSON.stringify(payload))
    this.sendDatagram(opCode, buffer)
  }

  private routeAndSend(event: string, data: unknown, msgId?: string): void {
    this.sendJsonStream(TransportOpCode.KEY_SYNC, { event, msgId, data })
  }

  public sendEvent(event: string, data?: unknown, callback?: Function): void {
    const msgId = crypto.randomUUID()

    if (callback) {
      this.pendingAcks.set(msgId, {
        resolve: (val) => callback(null, val),
        reject: (err) => callback(err, null),
        startedAt: performance.now(),
        timeoutId: setTimeout(() => {
          this.pendingAcks.delete(msgId)
          callback(new Error('timeout'), null)
        }, 30000)
      })
    }

    this.routeAndSend(event, data, msgId)
  }

  public timeout(ms: number) {
    return {
      emit: (event: string, data: unknown, callback: Function) => {
        const msgId = crypto.randomUUID()
        this.pendingAcks.set(msgId, {
          resolve: (val) => callback(null, val),
          reject: () => callback(new Error('timeout'), null),
          startedAt: performance.now(),
          timeoutId: setTimeout(() => {
            this.pendingAcks.delete(msgId)
            callback(new Error('timeout'), null)
          }, ms)
        })
        this.routeAndSend(event, data, msgId)
      }
    }
  }
}

export function resolveTransportUrl(url: string): string {
  if (url && /^https?:\/\//i.test(url)) return url
  const configured = String(import.meta.env.VITE_TRANSPORT_URL || '').trim()
  if (configured) return configured
  const apiUrl = String(import.meta.env.VITE_API_URL || '').trim()
  if (/^https?:\/\//i.test(apiUrl)) return apiUrl.replace(/^http/i, 'https')
  return ''
}

export const transportClient = new NyxWebTransportClient()

export function connectSocket() {
  if (transportClient.connected || transportClient.connecting) return
  const token = useAuthStore.getState().accessToken || ''
  const certHash = import.meta.env.VITE_TRANSPORT_CERT_HASH
  transportClient.connect('', token, certHash)
}

export function disconnectSocket() {
  if (transportClient.connected) {
    transportClient.disconnect()
  }
}

export function emitSessionKeyRequest(
  conversationId: string,
  sessionId: string,
  targetId?: string
) {
  const meId = useAuthStore.getState().user?.id
  transportClient.sendEvent('session:request_key', {
    conversationId,
    sessionId,
    targetId,
    requesterId: meId
  })
}

export function emitSessionKeyFulfillment(payload: {
  requesterId: string
  conversationId: string
  sessionId: string
  encryptedKey: string
}) {
  transportClient.sendEvent('session:fulfill_response', payload)
}

export async function emitGroupKeyDistribution(
  conversationId: string,
  keys: {
    userId: string
    key: string
    targetDeviceId?: string
    targetDeviceKey?: string
    senderDeviceKey?: string
    senderSigningKeyV2?: string
    senderId?: string
  }[]
): Promise<void> {
  if (!transportClient.connected) throw new Error('Socket not connected')
  try {
    const { sendGroupKeyDistributionPairwise } = await import('../utils/crypto')
    const { pairwise } = await sendGroupKeyDistributionPairwise(conversationId, keys)
    if (pairwise > 0) logger.debug(`[T2] ${pairwise} envelope(s) sent via pairwise session`)
  } catch (e) {
    throw e instanceof Error ? e : new Error('Failed to distribute keys')
  }
}

export async function emitGroupKeyRequest(
  conversationId: string,
  targetSenderId?: string,
  targetDeviceKey?: string
) {
  const { useAuthStore } = await import('../store/auth')
  const myId = useAuthStore.getState().user?.id
  const { resolvePseudonymToUserId } = await import('../utils/crypto')

  const targetUserId = targetSenderId
    ? (resolvePseudonymToUserId(conversationId, targetSenderId) ?? targetSenderId)
    : undefined

  transportClient.sendEvent('group:request_key', {
    conversationId,
    targetSenderId: targetUserId,
    targetDeviceKey,
    requesterId: myId
  })
}

export function emitGroupKeyFulfillment(payload: {
  requesterId: string
  conversationId: string
  encryptedKey: string
  targetDeviceId?: string
  targetDeviceKey?: string
  senderDeviceKey?: string
  senderSigningKeyV2?: string
  drHeader?: any
  senderPseudonym?: string
}) {
  transportClient.sendEvent('group:fulfilled_key', payload)
}

export function emitMetadataUpdated(
  conversationId: string,
  encryptedMetadata: string,
  targetRecipients: string[],
  senderPseudonym?: string,
  adminCapabilityToken?: string
): void {
  transportClient.sendEvent('metadata:updated', {
    conversationId,
    encryptedMetadata,
    targetRecipients,
    senderPseudonym,
    adminCapabilityToken
  })
}

export const fireGhostSync = (conversationId: string, baseDelay: number = 1000) => {
  const randomDelay = Math.floor(Math.random() * 2500) + baseDelay
  setTimeout(async () => {
    try {
      const messageStore = (await import('../store/message')).useMessageStore.getState()
      await messageStore.sendMessage(
        conversationId,
        { content: JSON.stringify({ type: 'GHOST_SYNC', ts: Date.now() }) },
        undefined,
        { control: true }
      )
      logger.info(`[Ghost Sync] Fired for group ${conversationId}`)
    } catch (e) {
      logger.error('[Ghost Sync] Failed to send', e)
    }
  }, randomDelay)
}

export const fireProfileSync = (conversationId: string, baseDelay: number = 1000): void => {
  void (async () => {
    try {
      const { shouldFireProfileSync } = await import('@lib/groupProfileKeys')
      if (!(await shouldFireProfileSync(conversationId))) return
    } catch {}
    const randomDelay = Math.floor(Math.random() * 2500) + baseDelay
    setTimeout(() => {
      import('@lib/groupProfileKeys')
        .then(({ maybeFireProfileSync }) => maybeFireProfileSync(conversationId))
        .catch(() => {})
    }, randomDelay)
  })()
}
