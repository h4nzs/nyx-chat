// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';

import {
  SPQR_MAX_FRAME_B64_CHARS,
  SPQR_MAX_FRAMES_PER_MESSAGE,
  SPQR_RATCHET_WIRE_VERSION,
  buildSpqrHeader,
  decodeSpqrFrames,
  isSpqrHeader,
  parseSpqrHeader,
} from '../spqrWire';

const FRAME = Uint8Array.from([1, 2, 3, 250, 251, 252]);
const FRAME_B64 = 'AQID-vv8';

const V1_HEADER = { kemPk: 'AAAA', ct: 'BBBB', n: 0, pn: 0 };

describe('header v2', () => {
  it('build → parse → decode round-trip intact (including non-ASCII bytes)', () => {
    const header = buildSpqrHeader({ frames: [FRAME, FRAME] });
    expect(header.v).toBe(SPQR_RATCHET_WIRE_VERSION);

    const wire = JSON.parse(JSON.stringify(header)) as unknown;
    const parsed = parseSpqrHeader(wire);
    expect(parsed).not.toBeNull();
    expect(parsed!.b).toEqual([FRAME_B64, FRAME_B64]);
    expect(decodeSpqrFrames(parsed!)).toEqual([FRAME, FRAME]);
  });

  it('a v1 header is NEVER recognized as v2 (and vice versa)', () => {
    expect(isSpqrHeader(V1_HEADER)).toBe(false);
    expect(parseSpqrHeader(V1_HEADER)).toBeNull();
    expect(isSpqrHeader({ v: SPQR_RATCHET_WIRE_VERSION, b: [FRAME_B64] })).toBe(true);
    expect(isSpqrHeader(null)).toBe(false);
    expect(isSpqrHeader('v:2')).toBe(false);
    expect(isSpqrHeader({ v: 1, b: [FRAME_B64] })).toBe(false);
    expect(isSpqrHeader({ v: '2', b: [FRAME_B64] })).toBe(false);
  });

  it('rejects malformed v2 headers (network payload)', () => {
    const bad: unknown[] = [
      { v: 2 },
      { v: 2, b: [] },
      { v: 2, b: 'framebukanarray' },
      { v: 2, b: [''] },
      { v: 2, b: [null] },
      { v: 2, b: [123] },
      { v: 2, b: ['has spaces'] },
      { v: 2, b: ['plus+slash/'] },
      { v: 2, b: ['a'.repeat(SPQR_MAX_FRAME_B64_CHARS + 1)] },
      { v: 2, b: Array(SPQR_MAX_FRAMES_PER_MESSAGE + 1).fill(FRAME_B64) },
    ];
    for (const value of bad) {
      expect(parseSpqrHeader(value), JSON.stringify(value).slice(0, 40)).toBeNull();
    }
  });

  it('unknown extra fields are ignored (forward-compatible)', () => {
    const parsed = parseSpqrHeader({ v: 2, b: [FRAME_B64], n: 7, pn: 3, future: { x: 1 } });
    expect(parsed).toEqual({ v: 2, b: [FRAME_B64] });
  });

  it('the sender never produces a header without frames', () => {
    expect(() => buildSpqrHeader({ frames: [] })).toThrow(/no braid frame/);
    expect(() => buildSpqrHeader({ frames: [new Uint8Array()] })).toThrow(/frame is empty/);
    expect(() =>
      buildSpqrHeader({ frames: Array(SPQR_MAX_FRAMES_PER_MESSAGE + 1).fill(FRAME) })
    ).toThrow(/too many frames/);
  });
});

