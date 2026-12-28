// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import {
  createHandlerFailureReporter,
  makeGuardedOn,
  parseMailboxSubscribeTags,
  parseMailboxWakeTags,
  WSS_FIXED_EVENTS,
  WSS_KEYS_SYNC_EVENTS,
  wssDownstreamRoute,
  wssInboundTable
} from '../src/realtime/gateway.js'
import { CLIENT_CAPABILITIES, SERVER_CAPABILITIES } from '@nyx/shared'
import {
  negotiateWssCapabilities,
  parseAnnouncedCapabilities,
  recordWssCapabilities
} from '../src/utils/transportCapability.js'
import { renderMetricsText, resetMetricsForTests } from '../src/utils/metrics.js'
import { TransportOpCode } from '@nyx/shared'

const here = path.dirname(fileURLToPath(import.meta.url))
const handlersSource = readFileSync(path.join(here, '../src/network/realtimeHandlers.ts'), 'utf8')
const gatewaySource = readFileSync(path.join(here, '../src/realtime/gateway.ts'), 'utf8')

function extractHandledKeySyncEvents(source: string): string[] {
  const fnStart = source.indexOf('export async function handleKeySync')
  assert.ok(fnStart >= 0, 'handleKeySync must exist in realtimeHandlers.ts')
  const fnSource = source.slice(fnStart, source.indexOf('\n}', fnStart) + 2)

  const cases = new Set<string>()
  const re = /case\s+'([^']+)'/g
  let m: RegExpExecArray | null
  while ((m = re.exec(fnSource)) !== null) cases.add(m[1]!)
  return [...cases].sort()
}

test('WSS_KEYS_SYNC_EVENTS is non-empty and unique', () => {
  assert.ok(WSS_KEYS_SYNC_EVENTS.length >= 16, 'at least 16 KEY_SYNC events')
  assert.equal(new Set(WSS_KEYS_SYNC_EVENTS).size, WSS_KEYS_SYNC_EVENTS.length, 'no duplicates')
})

test('inbound table = fixed routes + all KEY_SYNC, no duplicates', () => {
  const table = wssInboundTable()
  const events = table.map((entry) => entry.event)

  assert.deepEqual(
    events,
    [...WSS_FIXED_EVENTS, ...WSS_KEYS_SYNC_EVENTS],
    'registration order & content must be exactly the fixed routes then KEY_SYNC'
  )
  assert.equal(new Set(events).size, events.length, 'duplicate registration = handler runs twice')

  const kindOf = (event: string) => table.find((entry) => entry.event === event)?.kind
  assert.equal(kindOf('webrtc:secure_signal'), 'webrtc')
  for (const event of WSS_KEYS_SYNC_EVENTS) {
    assert.equal(kindOf(event), 'keysync', `${event} must be forwarded to handleKeySync`)
  }
})

test('every WSS gateway event has a case in handleKeySync (no stale/typo events)', () => {
  const handled = new Set(extractHandledKeySyncEvents(handlersSource))
  const missing = WSS_KEYS_SYNC_EVENTS.filter((e) => !handled.has(e))
  assert.deepEqual(missing, [], 'event is forwarded by the gateway but no handler handles it')
})

test('every handleKeySync case can be reached from WSS (no WT-only gaps)', () => {
  const handled = new Set(extractHandledKeySyncEvents(handlersSource))
  const wssEvents = new Set<string>([...WSS_FIXED_EVENTS, ...WSS_KEYS_SYNC_EVENTS])
  const gaps = handled.size > 0 ? [...handled].filter((e) => !wssEvents.has(e)) : []

  assert.deepEqual(
    gaps,
    [],
    `handleKeySync case without a WSS route (fallback clients lose this event): ${gaps.join(', ')}`
  )
})

test('downstream routing: every opcode maps to the right event', () => {
  const json = { from: 'peer', type: 'offer', payload: 'x' }

  assert.deepEqual(wssDownstreamRoute(TransportOpCode.CHAT_MESSAGE, json), {
    event: 'message:new',
    payload: json
  })
  assert.deepEqual(wssDownstreamRoute(TransportOpCode.KICK, json), {
    event: 'force_logout',
    payload: json
  })
  assert.deepEqual(wssDownstreamRoute(TransportOpCode.ACK, { msgId: 'm1', data: { ok: true } }), {
    event: 'message:ack_delivered',
    payload: { msgId: 'm1', data: { ok: true } }
  })

  for (const opCode of [TransportOpCode.WEBRTC_SIGNAL, TransportOpCode.WEBRTC_ICE]) {
    const route = wssDownstreamRoute(opCode, json)
    assert.equal(route.event, 'webrtc:secure_signal')
    assert.notEqual(route.event, 'message:new', 'WebRTC signals must not be sent as chat messages')
    assert.equal(route.payload, json, 'the relay envelope is forwarded intact')
  }
})

test('downstream routing: KEY_SYNC uses the event from the payload and sends `data` only', () => {
  const keySync = TransportOpCode.KEY_SYNC
  const receipt = { event: 'receipt:batch', data: { conversationId: 'c1', ciphertext: 'opaque' } }
  assert.deepEqual(wssDownstreamRoute(keySync, receipt), {
    event: 'receipt:batch',
    payload: { conversationId: 'c1', ciphertext: 'opaque' }
  })

  assert.deepEqual(wssDownstreamRoute(keySync, {}), { event: 'message:new', payload: undefined })
  assert.deepEqual(wssDownstreamRoute(keySync, { event: 42, data: 'x' }), {
    event: 'message:new',
    payload: 'x'
  })
  assert.deepEqual(wssDownstreamRoute(keySync, { event: '', data: 'x' }), {
    event: 'message:new',
    payload: 'x'
  })
})

test('guard: a throwing handler does not escape as an unhandledRejection, the connection is closed', async () => {
  const listeners = new Map<string, (...args: unknown[]) => void>()
  let disconnects = 0
  const fakeSocket = {
    on(event: string, listener: (...args: unknown[]) => void) {
      listeners.set(event, listener)
    },
    disconnect() {
      disconnects += 1
    }
  }
  const guardedOn = makeGuardedOn(
    fakeSocket as never,
    createHandlerFailureReporter(fakeSocket as never, 'u1')
  )

  const replies: unknown[] = []
  guardedOn('webrtc:secure_signal', async () => {
    throw new Error('boom')
  })
  const listener = listeners.get('webrtc:secure_signal')
  assert.ok(listener, 'the handler must be registered')
  listener({ payload: 1 }, (reply: unknown) => replies.push(reply))

  await new Promise((resolve) => setTimeout(resolve, 0))

  assert.equal(disconnects, 1, 'a broken session is reset, the process stays alive')
  assert.deepEqual(
    replies,
    [{ ok: false, error: 'INTERNAL_ERROR' }],
    'the client callback is answered, does not hang'
  )
})

test('guard: a successful handler does not close the connection and sends no reply', async () => {
  const listeners = new Map<string, (...args: unknown[]) => void>()
  let disconnects = 0
  const guardedOn = makeGuardedOn(
    {
      on(event, listener) {
        listeners.set(event, listener)
      },
      disconnect() {
        disconnects += 1
      }
    } as never,
    () => {
      throw new Error('should not be called')
    }
  )

  const seen: unknown[][] = []
  guardedOn('webrtc:secure_signal', async (...args) => {
    seen.push(args)
  })
  listeners.get('webrtc:secure_signal')!({ to: 'opaque', type: 'offer' })
  await new Promise((resolve) => setTimeout(resolve, 0))

  assert.deepEqual(seen, [[{ to: 'opaque', type: 'offer' }]], 'argumen passed through unchanged')
  assert.equal(disconnects, 0)
})

test('WSS capabilities: legacy client (no field) = empty list, not an error', () => {
  assert.deepEqual(parseAnnouncedCapabilities(undefined), [])
  assert.deepEqual(parseAnnouncedCapabilities(null), [])
  assert.deepEqual(parseAnnouncedCapabilities([]), [])
  assert.deepEqual(negotiateWssCapabilities(undefined), [])
})

test('WSS capabilities: malformed shapes are rejected as legacy (one bad client does not break the handshake)', () => {
  for (const bad of [
    'spqr-ratchet',
    42,
    { caps: ['x'] },
    [1],
    [''],
    ['a'.repeat(65)],
    Array(33).fill('c')
  ]) {
    assert.deepEqual(
      parseAnnouncedCapabilities(bad),
      [],
      `malformed shape passed: ${JSON.stringify(bad)}`
    )
  }
})

test('WSS capabilities: intersection with SERVER_CAPABILITIES (a client cannot enable what is absent)', () => {
  assert.deepEqual(
    parseAnnouncedCapabilities(['hello-v1', CLIENT_CAPABILITIES.SPQR_RATCHET, 'hello-v1']),
    ['hello-v1', CLIENT_CAPABILITIES.SPQR_RATCHET],
    'duplicates dropped, client order preserved'
  )
  assert.deepEqual(
    negotiateWssCapabilities(['kt-lite', CLIENT_CAPABILITIES.SPQR_RATCHET]),
    [CLIENT_CAPABILITIES.SPQR_RATCHET],
    'unknown server capabilities never enter the result'
  )
  assert.deepEqual(negotiateWssCapabilities([...SERVER_CAPABILITIES]), [...SERVER_CAPABILITIES])
  assert.deepEqual(
    negotiateWssCapabilities(['multi-device']),
    [],
    'absent capabilities are not advertised'
  )
})

test('WSS capabilities visible in metrics: per capability, and "none" when nothing matches', () => {
  resetMetricsForTests()
  recordWssCapabilities([])
  recordWssCapabilities([CLIENT_CAPABILITIES.SPQR_RATCHET])
  recordWssCapabilities([CLIENT_CAPABILITIES.HELLO_V1, CLIENT_CAPABILITIES.SPQR_RATCHET])

  const text = renderMetricsText()
  const value = (capability: string): number => {
    const match = text.match(
      new RegExp(`nyx_wss_capability_total\\{capability="${capability}"\\} (\\d+)`)
    )
    return match ? Number.parseInt(match[1]!, 10) : 0
  }
  assert.equal(value('none'), 1, 'connections without a matching capability are recorded as none')
  assert.equal(
    value(CLIENT_CAPABILITIES.SPQR_RATCHET),
    2,
    'spqr-ratchet rollout must be measurable'
  )
  assert.equal(value(CLIENT_CAPABILITIES.HELLO_V1), 1)
  resetMetricsForTests()
})

test('the gateway only advertises capabilities via the shared helper (no local list)', () => {
  assert.doesNotMatch(gatewaySource, /'spqr-ratchet'/, 'capability names live in @nyx/shared')
  assert.doesNotMatch(
    gatewaySource,
    /negotiateWssCapabilities\(\[/,
    'the intersection is computed by the helper, not a local list'
  )
})

test('data-path rate limiting lives in the HANDLER, not the gateway (one count for two transports)', () => {
  for (const bucket of ['chat_message', 'message_ack_delivered']) {
    assert.doesNotMatch(
      gatewaySource,
      new RegExp(`checkRateLimit\\(userId, '${bucket}'`),
      `bucket '${bucket}' must be installed in realtimeHandlers, not the gateway`
    )
  }
  assert.match(
    gatewaySource,
    /isActiveDeviceAllowed\(userId, deviceId\)/,
    'the gateway still checks the active device'
  )
})

test('the gateway forwards msgId to the handler (ACK parity with the WT path)', () => {
  assert.match(
    gatewaySource,
    /msgId: typeof msgId === 'string' \? msgId : ''/,
    'the gateway must forward msgId (2nd arg) to handleKeySync'
  )
})

test('mailbox wake subscriptions accept only valid 43-char tags and cap the list', () => {
  const tagA = 'A'.repeat(43)
  const tagB = 'B'.repeat(43)
  assert.deepEqual(parseMailboxSubscribeTags({ tags: [tagA, tagA, tagB] }), [tagA, tagB])
  assert.equal(parseMailboxSubscribeTags({ tags: ['short'] }), null)
  assert.equal(parseMailboxSubscribeTags({ tags: 'not-array' }), null)
  assert.equal(parseMailboxSubscribeTags(null), null)
  assert.equal(parseMailboxSubscribeTags({ tags: Array.from({ length: 257 }, () => tagA) }), null)
  assert.deepEqual(parseMailboxWakeTags(JSON.stringify({ tags: [tagA, 'bad', tagA] })), [tagA])
  assert.deepEqual(parseMailboxWakeTags('not-json'), [])
})

test('gateway checks active device on connect, inbound handlers, and downstream delivery', () => {
  const connectStart = gatewaySource.indexOf('io.use(')
  const connectEnd = gatewaySource.indexOf("io.on('connection'")
  assert.ok(connectStart >= 0 && connectEnd > connectStart)
  const connectGate = gatewaySource.slice(connectStart, connectEnd)
  assert.match(connectGate, /evaluateTokenGate\(/)
  assert.match(connectGate, /wssSessionAllowed\(/, 'connect checks the active device')
  assert.ok(
    (gatewaySource.match(/await wssSessionAllowed\(/g) ?? []).length >= 4,
    'connect, both inbound handlers and downstream check access'
  )
  const downstreamStart = gatewaySource.indexOf("subscribe('nyx:downstream'")
  assert.ok(downstreamStart > 0)
  const downstream = gatewaySource.slice(downstreamStart)
  assert.match(downstream, /await wssSessionAllowed\(/, 'delivery rechecks access')
  assert.match(downstream, /sock\.disconnect\(true\)/, 'revoked sockets are closed')
})
