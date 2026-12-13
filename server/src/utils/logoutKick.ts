// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// Kick is always device-scoped; without a deviceId no kick happens, because that would mean logout-all.

export interface DeviceLogoutKick {
  userId: string
  deviceId: string
  reason: string
}

export function planDeviceLogoutKick(input: {
  userId?: string | null
  deviceId?: string | null
  reason?: string
}): DeviceLogoutKick | null {
  const userId = typeof input.userId === 'string' ? input.userId.trim() : ''
  const deviceId = typeof input.deviceId === 'string' ? input.deviceId.trim() : ''
  if (!userId || !deviceId) return null
  return { userId, deviceId, reason: input.reason ?? 'logout' }
}
