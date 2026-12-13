// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

export const SPQR_RATCHET_WIRE_VERSION = 2;

export const SPQR_MAX_FRAMES_PER_MESSAGE = 16;

export const SPQR_MAX_FRAME_B64_CHARS = 4096;

export interface SpqrDrHeader {
  v: typeof SPQR_RATCHET_WIRE_VERSION;
  b: string[];
}

const B64_RE = /^[A-Za-z0-9_-]+$/;

export function isSpqrHeader(raw: unknown): boolean {
  return typeof raw === 'object' && raw !== null && (raw as { v?: unknown }).v === SPQR_RATCHET_WIRE_VERSION;
}

export function parseSpqrHeader(raw: unknown): SpqrDrHeader | null {
  if (!isSpqrHeader(raw)) return null;
  const value = raw as { b?: unknown };
  if (!Array.isArray(value.b)) return null;
  if (value.b.length === 0 || value.b.length > SPQR_MAX_FRAMES_PER_MESSAGE) return null;
  const framesValid = value.b.every((frame): frame is string =>
    typeof frame === 'string' && frame.length > 0 && frame.length <= SPQR_MAX_FRAME_B64_CHARS && B64_RE.test(frame)
  );
  if (!framesValid) return null;
  return { v: SPQR_RATCHET_WIRE_VERSION, b: value.b as string[] };
}

export function buildSpqrHeader(input: { frames: Uint8Array[] }): SpqrDrHeader {
  if (input.frames.length === 0) throw new Error('spqr-wire: tidak ada frame braid');
  if (input.frames.length > SPQR_MAX_FRAMES_PER_MESSAGE) {
    throw new Error(`spqr-wire: terlalu banyak frame (${input.frames.length})`);
  }
  const b = input.frames.map((frame) => {
    if (frame.length === 0) throw new Error('spqr-wire: frame kosong');
    const encoded = base64UrlFromBytes(frame);
    if (encoded.length > SPQR_MAX_FRAME_B64_CHARS) {
      throw new Error(`spqr-wire: frame terlalu besar (${encoded.length} karakter)`);
    }
    return encoded;
  });
  return { v: SPQR_RATCHET_WIRE_VERSION, b };
}

export function decodeSpqrFrames(header: SpqrDrHeader): Uint8Array[] {
  return header.b.map((frame) => bytesFromBase64Url(frame));
}

function base64UrlFromBytes(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function bytesFromBase64Url(value: string): Uint8Array {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  const withPadding = padded + '='.repeat((4 - (padded.length % 4)) % 4);
  const binary = atob(withPadding);
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) out[index] = binary.charCodeAt(index);
  return out;
}
