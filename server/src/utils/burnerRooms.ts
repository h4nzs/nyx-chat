// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { randomBytes } from 'node:crypto'
import { openAtRest, sealAtRest } from './atRestSecrets.js'

export const BURNER_TERMINATED_TTL_SECONDS = 86400;

export const BURNER_HOST_TTL_SECONDS = 7 * 86400;

export function burnerTerminatedKey(roomId: string): string {
  return `burner:terminated:${roomId}`;
}

export function burnerHostKey(roomId: string): string {
  return `burner:host:${roomId}`;
}

export function isValidBurnerRoomId(roomId: unknown): roomId is string {
  return typeof roomId === 'string' && /^burner_[A-Za-z0-9]{1,64}$/.test(roomId);
}

export function newBurnerRoomId(): string {
  return `burner_${randomBytes(16).toString('hex')}`;
}

export interface BurnerHostBundle {
  userId: string
  deviceId: string
  pqPk: string
}

const BUNDLE_USER_ID_MAX = 64
const BUNDLE_DEVICE_ID_MAX = 64
const BUNDLE_KEY_MAX = 4096

function isBundleString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max
}

export interface BurnerHostInput {
  deviceId: string
  pqPk: string
}

export function parseBurnerHostInput(value: unknown): BurnerHostInput | null {
  if (!value || typeof value !== 'object') return null
  const { deviceId, pqPk } = value as Partial<BurnerHostInput>
  if (!isBundleString(deviceId, BUNDLE_DEVICE_ID_MAX)) return null
  if (!isBundleString(pqPk, BUNDLE_KEY_MAX)) return null
  return { deviceId, pqPk }
}

export function toBurnerHostStatus(bundle: BurnerHostBundle | null): BurnerHostBundle | null {
  if (!bundle) return null
  return { userId: bundle.userId, deviceId: bundle.deviceId, pqPk: bundle.pqPk }
}

export async function encodeBurnerHost(bundle: BurnerHostBundle): Promise<string> {
  return sealAtRest(JSON.stringify(bundle))
}

// A missing or corrupt host row returns null, and every caller must fail closed:
// a room without a host row may not accept guest actions.
export async function decodeBurnerHost(sealed: string | null | undefined): Promise<BurnerHostBundle | null> {
  const raw = await openAtRest(sealed).catch(() => null)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<BurnerHostBundle>
    if (
      isBundleString(parsed.userId, BUNDLE_USER_ID_MAX)
      && isBundleString(parsed.deviceId, BUNDLE_DEVICE_ID_MAX)
      &&       isBundleString(parsed.pqPk, BUNDLE_KEY_MAX)
    ) {
      return {
        userId: parsed.userId,
        deviceId: parsed.deviceId,
        pqPk: parsed.pqPk,
      }
    }
  } catch {
  }
  return null
}
