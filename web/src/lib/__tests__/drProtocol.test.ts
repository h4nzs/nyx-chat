// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  shouldIncludeHandshake,
  getHandshakePayload,
  attachClientProtocolFields,
  trimPaddedPlaintext,
} from '../drProtocol';

describe('drProtocol — trimPaddedPlaintext (echo fix)', () => {
  const encode = (s: string) => Array.from(new TextEncoder().encode(s));

  it('memangkas marker 0x80 + zero-fill (padded plaintext)', () => {
    const json = encode('{"content":"halo"}');
    const padded = new Uint8Array([...json, 0x80, 0, 0, 0, 0]);
    const trimmed = trimPaddedPlaintext(padded);
    expect(new TextDecoder().decode(trimmed)).toBe('{"content":"halo"}');
  });

  it('passthrough when the buffer is not padded (no marker)', () => {
    const raw = new Uint8Array(encode('plain'));
    expect(Array.from(trimPaddedPlaintext(raw))).toEqual(Array.from(raw));
  });

  it('passthrough when all bytes are zero (marker not found)', () => {
    expect(trimPaddedPlaintext(new Uint8Array(8))).toEqual(new Uint8Array(8));
  });

  it('empty buffer → empty', () => {
    expect(trimPaddedPlaintext(new Uint8Array(0)).length).toBe(0);
  });

  it('plaintext ending in a data byte ≠ marker is not trimmed wrongly', () => {
    const raw = new Uint8Array(encode('ok{}}'));
    expect(Array.from(trimPaddedPlaintext(raw))).toEqual(Array.from(raw));
  });
});

const HS = {
  initiatorSigningKey: 'sig-key-b64',
  initiatorCiphertexts: 'cts-b64',
  otpkId: 7,
};

describe('drProtocol — x3dh-until-confirmed', () => {
  it('just established → must carry the handshake', () => {
    expect(shouldIncludeHandshake({}, true)).toBe(true);
  });

  it('initial state with a handshake copy → carries it', () => {
    expect(shouldIncludeHandshake({ pendingHandshake: HS }, false)).toBe(true);
    expect(getHandshakePayload({ pendingHandshake: HS })).toEqual(HS);
  });

  it('peer confirmed → stops carrying the handshake', () => {
    const state = { pendingHandshake: HS, peerSessionConfirmed: true };
    expect(shouldIncludeHandshake(state, false)).toBe(false);
    expect(getHandshakePayload(state)).toBeNull();
  });

  it('no handshake copy (receiver/bob side) → does not carry x3dh', () => {
    expect(shouldIncludeHandshake({}, false)).toBe(false);
    expect(getHandshakePayload({})).toBeNull();
  });

  it('confirmed flag missing but a copy exists → still carries it (safe, self-terminating)', () => {
    expect(getHandshakePayload({ pendingHandshake: HS })).toEqual(HS);
  });
});

describe('drProtocol — attachClientProtocolFields', () => {
  it('client fields are not stripped when the worker state is re-persisted', () => {
    const workerState = {
      KEMs: { publicKey: 'pk', privateKey: 'sk' },
      RK: 'rk',
      Ns: 3,
    };
    const previous = {
      pendingHandshake: HS,
      peerSessionConfirmed: false,
    };
    const merged = attachClientProtocolFields(workerState, previous, {});
    expect(merged.pendingHandshake).toEqual(HS);
    expect(merged.peerSessionConfirmed).toBe(false);
    expect((merged as unknown as Record<string, unknown>).Ns).toBe(3);
  });

  it('patch wins over previous values (e.g. confirm on successful decrypt)', () => {
    const merged = attachClientProtocolFields(
      { Ns: 4 },
      { pendingHandshake: HS, peerSessionConfirmed: false },
      { peerSessionConfirmed: true }
    );
    expect(merged.peerSessionConfirmed).toBe(true);
    expect(merged.pendingHandshake).toEqual(HS);
  });

});
