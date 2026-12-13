// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

export function isForceLogoutForThisDevice(
  eventDeviceId: string | undefined | null,
  localDeviceId: string | null | undefined
): boolean {
  if (!eventDeviceId) return true;
  if (!localDeviceId) return true;
  return eventDeviceId === localDeviceId;
}

export type KickDisposition =
  | { action: 'ignore'; deviceId?: string }
  | { action: 'auth_banned'; reason: string }
  | { action: 'force_logout'; payload: Record<string, unknown> };

export function classifyKickPayload(
  payload: Record<string, unknown> | null | undefined,
  localDeviceId: string | null | undefined
): KickDisposition {
  const json = payload ?? {};
  const eventDeviceId = typeof json.deviceId === 'string' ? json.deviceId : undefined;
  if (!isForceLogoutForThisDevice(eventDeviceId, localDeviceId)) {
    return { action: 'ignore', deviceId: eventDeviceId };
  }
  if (!eventDeviceId && typeof json.reason === 'string') {
    return { action: 'auth_banned', reason: json.reason };
  }
  return { action: 'force_logout', payload: json };
}
