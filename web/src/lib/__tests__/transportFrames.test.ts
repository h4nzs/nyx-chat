// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  appendTransportChunk,
  MAX_TRANSPORT_FRAME_BYTES,
  takeTransportFrame,
} from '../transportFrames';

function frame(opCode: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + payload.length);
  out[0] = opCode;
  new DataView(out.buffer).setUint32(1, payload.length, false);
  out.set(payload, 5);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

describe('transportFrames', () => {
  it('waits for a complete frame instead of dropping a fragmented one', () => {
    const full = frame(0x0b, new Uint8Array([1, 2, 3, 4]));
    const first = takeTransportFrame(full.subarray(0, 3));
    expect(first.frame).toBeNull();
    expect(first.rest).toEqual(full.subarray(0, 3));

    const merged = appendTransportChunk(first.rest, full.subarray(3));
    const second = takeTransportFrame(merged);
    expect(second.frame).toEqual({ opCode: 0x0b, payload: new Uint8Array([1, 2, 3, 4]) });
    expect(second.rest).toHaveLength(0);
  });

  it('returns every frame in a coalesced chunk', () => {
    const buffer = concat(
      frame(0x01, new Uint8Array([1])),
      frame(0x02, new Uint8Array([2, 3])),
    );

    const first = takeTransportFrame(buffer);
    expect(first.frame?.opCode).toBe(0x01);
    const second = takeTransportFrame(first.rest);
    expect(second.frame).toEqual({ opCode: 0x02, payload: new Uint8Array([2, 3]) });
    expect(second.rest).toHaveLength(0);
  });

  it('rejects a frame length above the safety cap', () => {
    const bad = new Uint8Array(5);
    bad[0] = 0x01;
    new DataView(bad.buffer).setUint32(1, MAX_TRANSPORT_FRAME_BYTES + 1, false);
    expect(() => takeTransportFrame(bad)).toThrow(/too large/);
  });
});
