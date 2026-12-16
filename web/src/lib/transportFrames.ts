// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only


export interface TransportFrame {
  opCode: number;
  payload: Uint8Array;
}

export interface FrameSlice {
  frame: TransportFrame | null;
  rest: Uint8Array;
}

export const MAX_TRANSPORT_FRAME_BYTES = 8 * 1024 * 1024;

export function takeTransportFrame(buffer: Uint8Array): FrameSlice {
  if (buffer.length < 5) return { frame: null, rest: buffer };

  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const length = view.getUint32(1, false);
  if (length > MAX_TRANSPORT_FRAME_BYTES) {
    throw new Error(`Transport frame too large: ${length} bytes`);
  }

  const total = 5 + length;
  if (buffer.length < total) return { frame: null, rest: buffer };

  return {
    frame: { opCode: buffer[0]!, payload: buffer.slice(5, total) },
    rest: buffer.subarray(total),
  };
}

export function appendTransportChunk(buffer: Uint8Array, chunk: Uint8Array): Uint8Array {
  if (buffer.length === 0) return chunk;
  const merged = new Uint8Array(buffer.length + chunk.length);
  merged.set(buffer, 0);
  merged.set(chunk, buffer.length);
  return merged;
}
