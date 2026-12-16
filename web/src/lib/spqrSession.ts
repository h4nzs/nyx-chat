// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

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
  if (input.authKey.length === 0) throw new SpqrSessionError('spqr-session: authKey is empty');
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
        throw new SpqrSessionError('spqr-session: key available without a braid frame');
      }
      return { state: current, frames, key: result.key };
    }
  }

  throw new SpqrSessionError(
    `spqr-session: message key not available after ${SPQR_MAX_STEPS_PER_MESSAGE} steps`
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
  if (input.frames.length === 0) throw new SpqrSessionError('spqr-session: no frames to apply');
  if (input.frames.length > SPQR_MAX_STEPS_PER_MESSAGE) {
    throw new SpqrSessionError(`spqr-session: too many frames (${input.frames.length})`);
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
