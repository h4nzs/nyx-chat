// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { TransportOpCode, MainToTransportWorker, TransportWorkerToMain } from '@nyx/shared'
import {
  appendTransportChunk,
  takeTransportFrame,
  type TransportFrame
} from '../lib/transportFrames'
import { createLogger } from '../lib/logger'

const logger = createLogger('transport')

let transport: WebTransport | null = null
let connectionGeneration = 0
let controlWriter: WritableStreamDefaultWriter<Uint8Array> | null = null
let datagramWriter: WritableStreamDefaultWriter<Uint8Array> | null = null

const CHAFF_INTERVAL_MS = 3000
const CHAFF_JITTER_MS = 500
const CHAFF_DATAGRAM_SIZE = 1000
let isChaffingActive = false

const chaffProfile = {
  enabled: true,
  intervalMs: CHAFF_INTERVAL_MS,
  jitterMs: CHAFF_JITTER_MS,
  sizeBytes: CHAFF_DATAGRAM_SIZE
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

function updateChaffProfile(input: {
  enabled?: boolean
  intervalMs?: number
  jitterMs?: number
  sizeBytes?: number
}) {
  if (typeof input.enabled === 'boolean') chaffProfile.enabled = input.enabled
  chaffProfile.intervalMs = clampInt(input.intervalMs, 500, 60_000, chaffProfile.intervalMs)
  chaffProfile.jitterMs = clampInt(input.jitterMs, 0, 5_000, chaffProfile.jitterMs)
  chaffProfile.sizeBytes = clampInt(input.sizeBytes, 1, 1000, chaffProfile.sizeBytes)
}

let sendChain: Promise<void> = Promise.resolve()
let pendingSends = 0

// A failed frame is re-queued (3 tries, 200 max) so a send is never lost in silence; chaff is dropped.
const MAX_RETRY_QUEUE = 200

const CAPABILITY_HELLO_TIMEOUT_MS = 5000
const retryQueue: {
  item: { opCode: number; payload: Uint8Array; useStream: boolean }
  attempts: number
}[] = []
let flushingRetries = false

const RETRYABLE_OPCODES = new Set<number>([
  TransportOpCode.CHAT_MESSAGE,
  // Chaff stays under the QUIC datagram MTU (~1200B) or the relay drops it without a word.
  TransportOpCode.KEY_SYNC
])

function flushRetryQueue() {
  if (flushingRetries || retryQueue.length === 0) return
  flushingRetries = true
  const pending = retryQueue.splice(0, retryQueue.length)
  for (const entry of pending) {
    enqueueSend(entry.item, entry.attempts)
  }
  flushingRetries = false
}

async function sendFrameItem(item: { opCode: number; payload: Uint8Array; useStream: boolean }) {
  if (!transport) return
  if (item.useStream) {
    const stream = await transport.createUnidirectionalStream()
    const writer = stream.getWriter()
    const frame = new Uint8Array(5 + item.payload.length)
    frame[0] = item.opCode
    new DataView(frame.buffer).setUint32(1, item.payload.length, false)
    frame.set(item.payload, 5)
    await writer.write(frame)
    await writer.close()
  } else if (datagramWriter) {
    const frame = new Uint8Array(5 + item.payload.length)
    frame[0] = item.opCode
    new DataView(frame.buffer).setUint32(1, item.payload.length, false)
    frame.set(item.payload, 5)
    await datagramWriter.write(frame)
  }
}

function enqueueSend(
  item: { opCode: number; payload: Uint8Array; useStream: boolean },
  attempts = 0
) {
  pendingSends++
  if (import.meta.env.DEV && pendingSends > 10) {
    logger.debug(`[perf:transport] send chain depth ${pendingSends}`)
  }
  sendChain = sendChain
    .then(() => sendFrameItem(item))
    .catch((e) => {
      logger.debug(
        'Transport: failed to send frame (connection closing):',
        e instanceof Error ? e.message : e
      )
      if (RETRYABLE_OPCODES.has(item.opCode) && attempts < 3) {
        if (retryQueue.length >= MAX_RETRY_QUEUE) retryQueue.shift()
        retryQueue.push({ item, attempts: attempts + 1 })
      }
    })
    .finally(() => {
      pendingSends--
    })
}

async function chaffingLoop() {
  if (isChaffingActive) return
  isChaffingActive = true

  while (isChaffingActive) {
    if (!transport || !datagramWriter || !chaffProfile.enabled) {
      await new Promise((r) => setTimeout(r, 1000))
      continue
    }

    const dummyPayload = new Uint8Array(chaffProfile.sizeBytes)
    self.crypto.getRandomValues(dummyPayload)
    enqueueSend({ opCode: TransportOpCode.CHAFF, payload: dummyPayload, useStream: false })

    const jitter = Math.floor(Math.random() * (chaffProfile.jitterMs * 2)) - chaffProfile.jitterMs
    await new Promise((r) => setTimeout(r, Math.max(500, chaffProfile.intervalMs + jitter)))
  }
}

function startChaffing() {
  chaffingLoop().catch(logger.error)
}

function stopChaffing() {
  isChaffingActive = false
}

async function initWebTransport(
  url: string,
  token: string,
  certificateHash?: string,
  deviceIdentity?: string
) {
  // Only the current transport may report CLOSED/ERROR; an old one used to look like a real disconnect.
  const generation = ++connectionGeneration
  const isCurrent = () => generation === connectionGeneration
  let wt: WebTransport | null = null
  const abandon = () => {
    try {
      wt?.close()
    } catch {}
  }
  try {
    const options: WebTransportOptions = {}
    if (certificateHash && certificateHash.trim()) {
      const hex = certificateHash.replace(/[:\s]/g, '')
      if (hex.length === 64) {
        const match = hex.match(/.{1,2}/g)
        if (match) {
          const hashArray = new Uint8Array(match.map((byte) => parseInt(byte, 16)))
          options.serverCertificateHashes = [{ algorithm: 'sha-256', value: hashArray }]
        }
      }
    }

    wt = new WebTransport(url, options)
    transport = wt

    wt.closed
      .then((info) => {
        if (!isCurrent()) return
        stopChaffing()
        postMessage({
          type: 'DISCONNECTED',
          reason: info?.reason || 'connection closed',
          generation
        } satisfies TransportWorkerToMain)
      })
      .catch((err) => {
        if (!isCurrent()) return
        stopChaffing()
        postMessage({
          type: 'DISCONNECTED',
          reason: err?.message || 'connection error',
          generation
        } satisfies TransportWorkerToMain)
      })

    await wt.ready
    if (!isCurrent()) {
      abandon()
      return
    }

    const stream = await wt.createBidirectionalStream()
    if (!isCurrent()) {
      abandon()
      return
    }
    controlWriter = stream.writable.getWriter()
    datagramWriter = wt.datagrams.writable.getWriter()

    let parsedIdentity: unknown = null
    if (deviceIdentity) {
      try {
        parsedIdentity = JSON.parse(deviceIdentity)
      } catch (_e) {
        parsedIdentity = null
      }
    }
    const authData = JSON.stringify({ token, identity: parsedIdentity })
    const authBytes = new TextEncoder().encode(authData)

    const authFrame = new Uint8Array(1 + 4 + authBytes.length)
    authFrame[0] = 0x00
    const view = new DataView(authFrame.buffer)
    view.setUint32(1, authBytes.length, false)
    authFrame.set(authBytes, 5)

    await controlWriter.write(authFrame)
    if (!isCurrent()) {
      abandon()
      return
    }

    postMessage({ type: 'CONNECTED', generation } satisfies TransportWorkerToMain)
    startChaffing()
    flushRetryQueue()

    readIncomingStreams(wt.incomingUnidirectionalStreams).catch(logger.error)
    readIncomingBidirectionalStreams(wt.incomingBidirectionalStreams).catch(logger.error)
    readIncomingDatagrams(wt.datagrams.readable).catch(logger.error)
  } catch (error: unknown) {
    if (!isCurrent()) return
    const msg = error instanceof Error ? error.message : 'Connection failed'
    postMessage({ type: 'ERROR', error: msg, generation } satisfies TransportWorkerToMain)
  }
}

async function readIncomingStreams(readable: ReadableStream<ReadableStream<Uint8Array>>) {
  const reader = readable.getReader()
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (value) {
        readSingleStream(value).catch(logger.error)
      }
    }
  } finally {
    reader.releaseLock()
  }
}

async function readIncomingBidirectionalStreams(
  readable: ReadableStream<WebTransportBidirectionalStream>
) {
  const reader = readable.getReader()
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (value) {
        handleBidirectionalStream(value).catch(logger.error)
      }
    }
  } finally {
    reader.releaseLock()
  }
}

async function handleBidirectionalStream(stream: WebTransportBidirectionalStream) {
  const reader = stream.readable.getReader()
  const writer = stream.writable.getWriter()
  let buffer: Uint8Array = new Uint8Array(0)

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value) continue
      buffer = appendTransportChunk(buffer, value)

      while (true) {
        const { frame, rest } = takeTransportFrame(buffer)
        if (!frame) break
        postFrame(frame)
        if (frame.opCode === TransportOpCode.HANDSHAKE) {
          await writer.write(new Uint8Array([TransportOpCode.ACK, 0, 0, 0, 0]))
        }
        buffer = rest
      }
    }
  } finally {
    await writer.close()
    reader.releaseLock()
  }
}

async function readSingleStream(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  let buffer: Uint8Array = new Uint8Array(0)
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (value) buffer = appendTransportChunk(buffer, value)
      if (done) break
    }
  } finally {
    reader.releaseLock()
  }
  while (true) {
    const { frame, rest } = takeTransportFrame(buffer)
    if (!frame) break
    postFrame(frame)
    buffer = rest
  }
}

async function readIncomingDatagrams(readable: ReadableStream<Uint8Array>) {
  const reader = readable.getReader()
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (value) {
        try {
          processChunk(value)
        } catch (error) {
          logger.warn('[transport] datagram rejected', error)
        }
      }
    }
  } finally {
    reader.releaseLock()
  }
}

function postFrame(frame: TransportFrame) {
  postMessage(
    {
      type: 'DATA_RECEIVED',
      opCode: frame.opCode as TransportOpCode,
      payload: frame.payload
    } satisfies TransportWorkerToMain,
    [frame.payload.buffer as ArrayBuffer]
  )
}

function processChunk(chunk: Uint8Array) {
  let buffer = chunk
  while (true) {
    const { frame, rest } = takeTransportFrame(buffer)
    if (!frame) return
    postFrame(frame)
    buffer = rest
  }
}

self.onmessage = async (event: MessageEvent<MainToTransportWorker>) => {
  const data = event.data
  switch (data.type) {
    case 'CONNECT':
      if (transport) {
        connectionGeneration++
        try {
          transport.close()
        } catch {}
        transport = null
      }
      await initWebTransport(data.url, data.token, data.certificateHash, data.deviceIdentity)
      break
    case 'CHAFF_CONFIG':
      updateChaffProfile(data)
      break
    case 'DISCONNECT':
      {
        const generation = ++connectionGeneration
        if (transport) {
          stopChaffing()
          if (datagramWriter) {
            try {
              datagramWriter.releaseLock()
            } catch {}
            datagramWriter = null
          }
          transport.close()
          transport = null
          postMessage({
            type: 'DISCONNECTED',
            reason: 'client closed',
            generation
          } satisfies TransportWorkerToMain)
        }
      }
      break
    case 'SEND_STREAM':
      if (transport) {
        enqueueSend({ opCode: data.opCode, payload: data.payload, useStream: true })
      }
      break
    case 'SEND_DATAGRAM':
      if (transport) {
        enqueueSend({ opCode: data.opCode, payload: data.payload, useStream: false })
      }
      break
    case 'CAPABILITY_HELLO':
      if (transport) {
        try {
          const stream = await transport.createBidirectionalStream()
          const writer = stream.writable.getWriter()
          const reader = stream.readable.getReader()

          const frame = new Uint8Array(5 + data.payload.length)
          frame[0] = TransportOpCode.HELLO
          new DataView(frame.buffer).setUint32(1, data.payload.length, false)
          frame.set(data.payload, 5)

          await writer.write(frame)
          await writer.close().catch(() => undefined)

          const timeout = new Promise<null>((resolve) =>
            setTimeout(() => resolve(null), CAPABILITY_HELLO_TIMEOUT_MS)
          )
          const readReply = (async () => {
            const { value, done } = await reader.read()
            return done || !value ? null : value
          })()

          const reply = await Promise.race([readReply, timeout])
          if (reply && reply.length >= 5) {
            const view = new DataView(reply.buffer, reply.byteOffset, reply.byteLength)
            const replyOpCode = reply[0] as TransportOpCode
            const replyLength = view.getUint32(1, false)
            if (reply.length >= 5 + replyLength) {
              const payload = new Uint8Array(reply.subarray(5, 5 + replyLength))
              postMessage(
                {
                  type: 'DATA_RECEIVED',
                  opCode: replyOpCode,
                  payload
                } satisfies TransportWorkerToMain,
                [payload.buffer]
              )
            }
          }
        } catch (e) {
          logger.debug(
            'Transport: capability HELLO failed to send:',
            e instanceof Error ? e.message : e
          )
        }
      }
      break
    case 'START_HANDSHAKE':
      if (transport) {
        let stream: WebTransportBidirectionalStream | null = null
        try {
          stream = await transport.createBidirectionalStream()
          const writer = stream.writable.getWriter()
          const reader = stream.readable.getReader()

          const frame = new Uint8Array(5 + data.payload.length)
          frame[0] = TransportOpCode.HANDSHAKE
          const view = new DataView(frame.buffer)
          view.setUint32(1, data.payload.length, false)
          frame.set(data.payload, 5)

          await writer.write(frame)
          await writer.close()

          const timeoutPromise = new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('Handshake timeout')), 5000)
          )

          const readPromise = (async () => {
            const { value, done } = await reader.read()
            if (done || !value) throw new Error('Stream closed prematurely')

            if (value[0] === TransportOpCode.ACK || value[0] === TransportOpCode.HANDSHAKE) {
              return true
            }
            throw new Error('Invalid handshake response')
          })()

          await Promise.race([readPromise, timeoutPromise])

          postMessage({
            type: 'HANDSHAKE_COMPLETED',
            success: true
          } satisfies TransportWorkerToMain)
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : 'Handshake failed'
          logger.error('Handshake failed:', e)
          postMessage({
            type: 'HANDSHAKE_COMPLETED',
            success: false,
            error: msg
          } satisfies TransportWorkerToMain)
        }
      }
      break
  }
}
