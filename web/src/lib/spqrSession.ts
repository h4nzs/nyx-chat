// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import { SPQR_MAX_FRAMES_PER_MESSAGE } from './spqrWire';
import type { SpqrDirection, SpqrRatchet } from './spqrRatchet';

export const SPQR_MAX_STEPS_PER_MESSAGE = SPQR_MAX_FRAMES_PER_MESSAGE;

export class SpqrSessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpqrSessionError';
  }
}

export function initSpqrSession(
  ratchet: SpqrRatchet,
  input: { authKey: Uint8Array; direction: SpqrDirection }
): Uint8Array {
  if (input.authKey.length === 0) throw new SpqrSessionError('spqr-session: authKey kosong');
  return ratchet.initialState({ authKey: input.authKey, direction: input.direction });
}

export interface SpqrSendStep {
  state: Uint8Array;
  frames: Uint8Array[];
  key: Uint8Array;
}

export function spqrSendStep(ratchet: SpqrRatchet, state: Uint8Array): SpqrSendStep {
  const frames: Uint8Array[] = [];
  let current = state;

  for (let step = 0; step < SPQR_MAX_STEPS_PER_MESSAGE; step++) {
    const result = ratchet.send(current);
    current = result.state;
    if (result.msg.length > 0) frames.push(result.msg);
    if (result.key && result.key.length > 0) {
      if (frames.length === 0) {
        throw new SpqrSessionError('spqr-session: key tersedia tanpa frame braid');
      }
      return { state: current, frames, key: result.key };
    }
  }

  throw new SpqrSessionError(
    `spqr-session: message key tidak tersedia setelah ${SPQR_MAX_STEPS_PER_MESSAGE} langkah`
  );
}

export interface SpqrRecvStep {
  state: Uint8Array;
  key: Uint8Array | null;
}

export function spqrRecvStep(
  ratchet: SpqrRatchet,
  input: { state: Uint8Array; frames: Uint8Array[] }
): SpqrRecvStep {
  if (input.frames.length === 0) throw new SpqrSessionError('spqr-session: tidak ada frame untuk diterapkan');
  if (input.frames.length > SPQR_MAX_STEPS_PER_MESSAGE) {
    throw new SpqrSessionError(`spqr-session: terlalu banyak frame (${input.frames.length})`);
  }

  let current = input.state;
  let key: Uint8Array | null = null;
  for (const frame of input.frames) {
    const result = ratchet.recv(current, frame);
    current = result.state;
    if (result.key && result.key.length > 0) key = result.key;
  }
  return { state: current, key };
}
