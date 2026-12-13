// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

export interface ChaffProfile {
  enabled: boolean;
  intervalMs: number;
  jitterMs: number;
  sizeBytes: number;
}

export const CHAFF_BASE_INTERVAL_MS = 3000;
export const CHAFF_BASE_JITTER_MS = 500;
export const CHAFF_MAXIMUM_INTERVAL_MS = 2000;
export const CHAFF_MAXIMUM_JITTER_MS = 400;
export const CHAFF_MAX_DATAGRAM_BYTES = 1000;

export function resolveChaffProfile(input: {
  visible: boolean;
  maximum?: boolean;
}): ChaffProfile {
  if (!input.visible) {
    return {
      enabled: false,
      intervalMs: CHAFF_BASE_INTERVAL_MS,
      jitterMs: CHAFF_BASE_JITTER_MS,
      sizeBytes: CHAFF_MAX_DATAGRAM_BYTES,
    };
  }
  return {
    enabled: true,
    intervalMs: input.maximum ? CHAFF_MAXIMUM_INTERVAL_MS : CHAFF_BASE_INTERVAL_MS,
    jitterMs: input.maximum ? CHAFF_MAXIMUM_JITTER_MS : CHAFF_BASE_JITTER_MS,
    sizeBytes: CHAFF_MAX_DATAGRAM_BYTES,
  };
}
