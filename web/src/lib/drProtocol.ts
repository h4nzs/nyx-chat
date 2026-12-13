// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

export interface DrProtocolStateView {
  peerSessionConfirmed?: boolean;
  pendingHandshake?: {
    initiatorSigningKey?: string;
    initiatorCiphertexts: string;
    otpkId?: number;
    handshakeVersion?: number;
    initiatorSigningKeyV2?: string;
  } | null;
  spqrAuthKey?: string;
  spqrDirection?: 'A2B' | 'B2A';
}

export interface DrHandshakePayload {
  initiatorSigningKey?: string;
  initiatorCiphertexts: string;
  otpkId?: number;
  handshakeVersion?: number;
  initiatorSigningKeyV2?: string;
}

export function shouldIncludeHandshake(
  state: DrProtocolStateView,
  justEstablished: boolean
): boolean {
  if (justEstablished) return true;
  if (state.peerSessionConfirmed) return false;
  return !!state.pendingHandshake;
}

export function getHandshakePayload(
  state: DrProtocolStateView
): DrHandshakePayload | null {
  if (state.peerSessionConfirmed) return null;
  return state.pendingHandshake ?? null;
}

export function trimPaddedPlaintext(buf: Uint8Array): Uint8Array {
  let i = buf.length - 1;
  while (i >= 0 && buf[i] === 0) i--;
  if (i < 0 || buf[i] !== 0x80) return buf;
  return buf.slice(0, i);
}

export function attachClientProtocolFields<S extends object>(
  workerState: S,
  previous: DrProtocolStateView,
  patch: DrProtocolStateView
): S & DrProtocolStateView {
  return {
    ...workerState,
    peerSessionConfirmed:
      patch.peerSessionConfirmed ?? previous.peerSessionConfirmed ?? false,
    pendingHandshake:
      patch.pendingHandshake !== undefined
        ? patch.pendingHandshake
        : (previous.pendingHandshake ?? null),
    spqrAuthKey:
      patch.spqrAuthKey !== undefined ? patch.spqrAuthKey : previous.spqrAuthKey,
    spqrDirection:
      patch.spqrDirection !== undefined ? patch.spqrDirection : previous.spqrDirection,
  };
}
