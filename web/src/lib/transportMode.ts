// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { TransportOpCode } from '@nyx/shared';

export type TransportMode = 'wt' | 'wss';

export interface ModeDecisionInput {
  currentMode: TransportMode;
  wtFailCount: number;
  wtMaxFails: number;
}

export interface ModeDecisionResult {
  mode: TransportMode;
  shouldSwitchToWss: boolean;
  shouldRetryWt: boolean;
}

export function decideTransportMode(input: ModeDecisionInput): ModeDecisionResult {
  if (input.currentMode === 'wss') {
    return { mode: 'wss', shouldSwitchToWss: false, shouldRetryWt: false };
  }
  if (input.wtFailCount >= input.wtMaxFails) {
    return { mode: 'wss', shouldSwitchToWss: true, shouldRetryWt: false };
  }
  return { mode: 'wt', shouldSwitchToWss: false, shouldRetryWt: true };
}

export function resolveRelayOrigin(
  apiUrl: string | undefined,
  dev: boolean,
  windowOrigin: string | undefined,
): string {
  const envUrl = (apiUrl ?? '').trim();
  if (envUrl.startsWith('/') && windowOrigin) return windowOrigin;
  const cleaned = envUrl.replace(/\/api\/?$/, '').replace(/\/$/, '');
  if (cleaned) return cleaned;
  if (dev && windowOrigin) return windowOrigin;
  return 'https://api.nyx.example';
}

export type OutgoingMapping =
  | { kind: 'fixed'; event: string }
  | { kind: 'derived' }
  | { kind: 'noop' };

export const OUTGOING_OPCODE_MAP: Record<TransportOpCode, OutgoingMapping> = {
  [TransportOpCode.CHAFF]: { kind: 'noop' },
  [TransportOpCode.CHAT_MESSAGE]: { kind: 'noop' },
  [TransportOpCode.KEY_SYNC]: { kind: 'derived' },
  [TransportOpCode.WEBRTC_SIGNAL]: { kind: 'fixed', event: 'webrtc:secure_signal' },
  [TransportOpCode.WEBRTC_ICE]: { kind: 'fixed', event: 'webrtc:secure_signal' },
  [TransportOpCode.ACK]: { kind: 'fixed', event: 'message:ack_delivered' },
  [TransportOpCode.KICK]: { kind: 'noop' },
  [TransportOpCode.HANDSHAKE]: { kind: 'noop' },
  [TransportOpCode.HELLO]: { kind: 'noop' },
};

export const MVP_OUTGOING_OPCODES: TransportOpCode[] = [
  TransportOpCode.KEY_SYNC,
  TransportOpCode.ACK,
  TransportOpCode.WEBRTC_SIGNAL,
  TransportOpCode.WEBRTC_ICE,
];
