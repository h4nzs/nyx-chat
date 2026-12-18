// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { Buffer } from 'buffer'
import type { IDeviceTemplate, IOneTimePreKey, IPreKeyBundle } from '@nyx/shared'
import { ApiError } from './errors.js'

export function toBase64Url(value: unknown): string {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return Buffer.from(value as Uint8Array).toString('base64url')
  }
  return String(value)
}

export function toOptionalBase64Url(value: unknown): string | null {
  if (value === null || value === undefined) return null
  return toBase64Url(value)
}

export interface DeviceTemplateSource {
  id: string
  pqPublicKey: unknown
  signingKeyV2: unknown
  preKeyBundle: {
    pqKey: unknown
    signatureV2: unknown
  } | null
}

export function toDeviceTemplate(device: DeviceTemplateSource): IDeviceTemplate {
  return {
    id: device.id,
    pqIdentityKey: toBase64Url(device.pqPublicKey),
    signingKeyV2: toBase64Url(device.signingKeyV2),
    signedPreKey: device.preKeyBundle
      ? {
          pqKey: toBase64Url(device.preKeyBundle.pqKey)
        }
      : null
  }
}

export interface OneTimePreKeyRow {
  id: string
  keyId: number
  pqPublicKey: unknown
}

export function toOneTimePreKey(row: OneTimePreKeyRow): IOneTimePreKey {
  return {
    keyId: row.keyId,
    pqKey: toBase64Url(row.pqPublicKey)
  }
}

// read mode never returns an OTPK: an unconsumed key could start two sessions.
export type OtpkMode = 'consume' | 'read'

export function parseOtpkMode(value: unknown): OtpkMode {
  return value === 'read' ? 'read' : 'consume'
}

// An exhausted pool is not an error; the field is absent, not null, because clients check presence.
export function toPreKeyBundle(
  template: IDeviceTemplate,
  otpk?: OneTimePreKeyRow | null
): IPreKeyBundle {
  const bundle: IPreKeyBundle = {
    deviceId: template.id,
    pqIdentityKey: template.pqIdentityKey,
    signingKeyV2: template.signingKeyV2,
    signedPreKey: template.signedPreKey
  }
  if (otpk) bundle.oneTimePreKey = toOneTimePreKey(otpk)
  return bundle
}

export function parseCachedDeviceTemplates(raw: string): IDeviceTemplate[] | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed) || parsed.length === 0) return null
    const templates = parsed.filter(
      (item): item is IDeviceTemplate =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as { id?: unknown }).id === 'string'
    )
    return templates.length === parsed.length ? templates : null
  } catch {
    return null
  }
}

export function requireBundleDevice<T extends { signingKeyV2: unknown; pqPublicKey: unknown }>(
  devices: T[]
): T {
  if (devices.length === 0) {
    throw new ApiError(404, 'User does not have any active devices.')
  }
  const device = devices[0]!
  if (!device.signingKeyV2 || !device.pqPublicKey) {
    throw new ApiError(404, 'Device identity not fully initialized.')
  }
  return device
}

export function toPublicDeviceBundle(device: {
  id: string
  pqPublicKey: unknown
  signingKeyV2: unknown
}): Record<string, unknown> {
  return {
    deviceId: device.id,
    pqIdentityKey: toBase64Url(device.pqPublicKey),
    signingKeyV2: toBase64Url(device.signingKeyV2)
  }
}
