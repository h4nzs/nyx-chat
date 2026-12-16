// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect } from 'vitest';
import { TransportOpCode } from '@nyx/shared';
import {
  decideTransportMode,
  OUTGOING_OPCODE_MAP,
  MVP_OUTGOING_OPCODES,
  resolveRelayOrigin,
} from '../transportMode';

describe('decideTransportMode', () => {
  it('stays in wss mode once switched to wss (sticky for the session)', () => {
    const res = decideTransportMode({ currentMode: 'wss', wtFailCount: 5, wtMaxFails: 2 });
    expect(res.mode).toBe('wss');
    expect(res.shouldSwitchToWss).toBe(false);
    expect(res.shouldRetryWt).toBe(false);
  });

  it('retries wt on failure below the threshold', () => {
    const res = decideTransportMode({ currentMode: 'wt', wtFailCount: 1, wtMaxFails: 2 });
    expect(res.mode).toBe('wt');
    expect(res.shouldRetryWt).toBe(true);
    expect(res.shouldSwitchToWss).toBe(false);
  });

  it('switches to wss after failures reach the threshold', () => {
    const res = decideTransportMode({ currentMode: 'wt', wtFailCount: 2, wtMaxFails: 2 });
    expect(res.mode).toBe('wss');
    expect(res.shouldSwitchToWss).toBe(true);
    expect(res.shouldRetryWt).toBe(false);
  });

  it('the threshold is configurable', () => {
    const res = decideTransportMode({ currentMode: 'wt', wtFailCount: 3, wtMaxFails: 4 });
    expect(res.mode).toBe('wt');
    expect(res.shouldRetryWt).toBe(true);
  });
});

describe('resolveRelayOrigin', () => {
  const origin = 'http://localhost:5173';

  it('relative URLs use the page origin, including production builds', () => {
    expect(resolveRelayOrigin('/api', false, origin)).toBe(origin);
    expect(resolveRelayOrigin('/api/', false, origin)).toBe(origin);
  });

  it('absolute URLs use that host without a /api suffix', () => {
    expect(resolveRelayOrigin('https://api.example.com/api', false, origin)).toBe(
      'https://api.example.com',
    );
    expect(resolveRelayOrigin('https://api.example.com', false, origin)).toBe(
      'https://api.example.com',
    );
  });

  it('dev without env uses the page origin', () => {
    expect(resolveRelayOrigin(undefined, true, origin)).toBe(origin);
  });

  it('production build without env uses the official fallback', () => {
    expect(resolveRelayOrigin(undefined, false, origin)).toBe('https://api.nyx.example');
  });
});

describe('OUTGOING_OPCODE_MAP parity', () => {
  it('every MVP opCode has a mapping that is not noop', () => {
    for (const op of MVP_OUTGOING_OPCODES) {
      const m = OUTGOING_OPCODE_MAP[op];
      expect(m.kind).not.toBe('noop');
    }
  });

  it('CHAT_MESSAGE is inbound-only after H (sends use REST + token)', () => {
    expect(OUTGOING_OPCODE_MAP[TransportOpCode.CHAT_MESSAGE]).toEqual({ kind: 'noop' });
  });

  it('presence/typing are no longer transport opcodes', () => {
    expect('PRESENCE' in TransportOpCode).toBe(false);
  });

  it('ACK -> message:ack_delivered', () => {
    expect(OUTGOING_OPCODE_MAP[TransportOpCode.ACK]).toEqual({ kind: 'fixed', event: 'message:ack_delivered' });
  });

  it('KEY_SYNC is derived (event from payload.event)', () => {
    expect(OUTGOING_OPCODE_MAP[TransportOpCode.KEY_SYNC]).toEqual({ kind: 'derived' });
  });

  it('WEBRTC_SIGNAL and WEBRTC_ICE map to webrtc:secure_signal (not noop)', () => {
    expect(OUTGOING_OPCODE_MAP[TransportOpCode.WEBRTC_SIGNAL]).toEqual({ kind: 'fixed', event: 'webrtc:secure_signal' });
    expect(OUTGOING_OPCODE_MAP[TransportOpCode.WEBRTC_ICE]).toEqual({ kind: 'fixed', event: 'webrtc:secure_signal' });
  });

  it('opCodes that really have no WSS equivalent stay noop', () => {
    const noopOpcodes = [
      TransportOpCode.CHAT_MESSAGE,
      TransportOpCode.CHAFF,
      TransportOpCode.KICK,
      TransportOpCode.HANDSHAKE,
      TransportOpCode.HELLO,
    ];
    for (const op of noopOpcodes) {
      expect(OUTGOING_OPCODE_MAP[op]).toEqual({ kind: 'noop' });
    }
  });

  it('all opCodes have a mapping entry (full parity)', () => {
    const allOpcodes = Object.values(TransportOpCode).filter(
      (v): v is TransportOpCode => typeof v === 'number',
    );
    for (const op of allOpcodes) {
      const m = OUTGOING_OPCODE_MAP[op];
      expect(m).toBeDefined();
      expect(['fixed', 'derived', 'noop']).toContain(m.kind);
    }
  });
});
