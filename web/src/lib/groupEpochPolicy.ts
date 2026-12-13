// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

export const GROUP_EPOCH_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const GROUP_EPOCH_MAX_MESSAGES = 500;

export interface ServerEpochState {
  rotatedAt?: number | null;
  createdAt?: number | null;
  messageSeq?: number | null;
}

export interface LocalEpochState {
  rotatedAt?: number;
  messageSeq?: number;
}

export interface EpochRotationInput {
  now: number;
  server: ServerEpochState;
  local?: LocalEpochState | null;
  maxAgeMs?: number;
  maxMessages?: number;
}

export type EpochRotationReason = 'age' | 'messages';

export type EpochRotationDecision =
  | { rotate: true; reason: EpochRotationReason }
  | { rotate: false; reason: 'fresh' };

function positive (value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export function decideEpochRotation (input: EpochRotationInput): EpochRotationDecision {
  const maxAgeMs = input.maxAgeMs ?? GROUP_EPOCH_MAX_AGE_MS;
  const maxMessages = input.maxMessages ?? GROUP_EPOCH_MAX_MESSAGES;

  const anchor = Math.max(
    positive(input.server.rotatedAt),
    positive(input.local?.rotatedAt),
    positive(input.server.createdAt),
  ) || input.now;

  const messageBaseline = positive(input.local?.messageSeq);
  const messagesSince = positive(input.server.messageSeq) - messageBaseline;
  if (messagesSince >= maxMessages) return { rotate: true, reason: 'messages' };

  if (input.now - anchor >= maxAgeMs) return { rotate: true, reason: 'age' };
  return { rotate: false, reason: 'fresh' };
}
