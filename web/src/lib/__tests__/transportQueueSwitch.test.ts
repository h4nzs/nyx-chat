// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { transportClient } from '@lib/transportClient'
import { TransportOpCode } from '@nyx/shared'

vi.mock('socket.io-client', () => ({
  io: vi.fn(() => ({
    on: vi.fn(),
    onAny: vi.fn(),
    emit: vi.fn(),
    disconnect: vi.fn(),
    connected: false
  })),
  Socket: class {}
}))

describe('WT→WSS queue migration (H2)', () => {
  beforeEach(() => {
    const t = transportClient as any
    t.mode = 'wt'
    t.connected = false
    t.offlineQueue = []
    t.wssOfflineQueue = []
    t.socket = null
    t.wtFailCount = 0
    t.wtConnectTimer = null
    t.wtConnecting = false
    t.lastWtGeneration = 0
    t.intentionalDisconnect = false
  })

  afterEach(() => {
    try {
      transportClient.disconnect()
    } catch {}
  })

  it('migrates queued WT messages to the WSS queue on connectWss (the early-return guard does not drop messages)', () => {
    const payload = new Uint8Array([104, 105, 33])
    transportClient.sendStream(TransportOpCode.CHAT_MESSAGE, payload)
    expect((transportClient as any).offlineQueue.length).toBe(1)

    ;(transportClient as any).socket = {
      on: vi.fn(),
      onAny: vi.fn(),
      emit: vi.fn(),
      disconnect: vi.fn()
    }
    ;(transportClient as any).mode = 'wss'

    ;(transportClient as any).connectWss()

    expect((transportClient as any).offlineQueue.length).toBe(0)
    expect((transportClient as any).wssOfflineQueue.length).toBe(1)
  })

  it('drops START_HANDSHAKE (WT-only) during transition, does not drop user messages', () => {
    const payload = new Uint8Array([104, 105, 33])
    transportClient.sendStream(TransportOpCode.CHAT_MESSAGE, payload)
    ;(transportClient as any).offlineQueue.push({
      type: 'START_HANDSHAKE',
      opCode: TransportOpCode.HANDSHAKE,
      payload
    })
    expect((transportClient as any).offlineQueue.length).toBe(2)

    ;(transportClient as any).socket = {
      on: vi.fn(),
      onAny: vi.fn(),
      emit: vi.fn(),
      disconnect: vi.fn()
    }
    ;(transportClient as any).mode = 'wss'

    ;(transportClient as any).connectWss()

    expect((transportClient as any).offlineQueue.length).toBe(0)
    expect((transportClient as any).wssOfflineQueue.length).toBe(1)
  })

  it('ignores DISCONNECTED from an old generation (a kick does not cut the active session)', () => {
    const t = transportClient as any
    t.mode = 'wt'
    t.connected = true
    t.connectedAt = Date.now()
    t.wtConnecting = false
    t.lastWtGeneration = 5
    const onDisconnect = vi.fn()
    t.on('disconnect', onDisconnect)

    t.handleWorkerMessage({
      data: { type: 'DISCONNECTED', reason: 'Kicked by server', generation: 4 }
    })

    expect(t.connected).toBe(true)
    expect(t.wtFailCount).toBe(0)
    expect(onDisconnect).not.toHaveBeenCalled()
    t.off('disconnect', onDisconnect)
  })

  it('an intentional close is not counted as a failure', () => {
    const t = transportClient as any
    t.mode = 'wt'
    t.connected = true
    t.connectedAt = Date.now()
    t.wtConnecting = false
    t.lastWtGeneration = 5
    t.intentionalDisconnect = true

    t.handleWorkerMessage({
      data: { type: 'DISCONNECTED', reason: 'client closed', generation: 6 }
    })

    expect(t.connected).toBe(false)
    expect(t.wtFailCount).toBe(0)
    expect(t.intentionalDisconnect).toBe(false)
  })

  it('ignores late WT events after fallback to wss (the banner is not red)', () => {
    const t = transportClient as any
    t.mode = 'wss'
    t.connected = true
    const onDisconnect = vi.fn()
    const onConnect = vi.fn()
    t.on('disconnect', onDisconnect)
    t.on('connect', onConnect)

    t.handleWorkerMessage({ data: { type: 'DISCONNECTED', reason: 'late wt close' } })
    t.handleWorkerMessage({ data: { type: 'CONNECTED' } })
    t.handleWorkerMessage({ data: { type: 'ERROR', error: 'late wt error' } })

    expect(onDisconnect).not.toHaveBeenCalled()
    expect(onConnect).not.toHaveBeenCalled()
    expect(t.connected).toBe(true)

    t.off('disconnect', onDisconnect)
    t.off('connect', onConnect)
  })
})
