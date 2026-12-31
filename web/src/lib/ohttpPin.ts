// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { OhttpKeyConfig } from '@nyx/shared'

export const OHTTP_CONFIG_PIN_KEY = 'nyx_ohttp_config_pin_v2'
export const OHTTP_HYBRID_PIN_KEY = 'nyx_ohttp_hybrid_pin_v1'
// Separate pins keep the preview egress key rotation independent from the core API.
export const OHTTP_PREVIEW_CONFIG_PIN_KEY = 'nyx_ohttp_preview_config_pin_v2'
export const OHTTP_PREVIEW_HYBRID_PIN_KEY = 'nyx_ohttp_preview_hybrid_pin_v1'

export class OhttpPinError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OhttpPinError'
  }
}

export interface OhttpPinDecision {
  keyId: number
  pinJson: string
  changed: boolean
}

type PinMap = Record<string, string>

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function digestPublicKey(publicKey: Uint8Array): Promise<string> {
  const copy = new Uint8Array(publicKey.length)
  copy.set(publicKey)
  return bytesToBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', copy)))
}

function parsePin(raw: string | null): PinMap {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: PinMap = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string' && /^\d+$/.test(key)) out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

function highestByKeyId(configs: readonly OhttpKeyConfig[]): OhttpKeyConfig {
  return configs.reduce((best, item) => (item.keyId > best.keyId ? item : best))
}

export async function evaluateOhttpConfigPin(
  configs: readonly OhttpKeyConfig[],
  pinnedRaw: string | null
): Promise<OhttpPinDecision> {
  if (configs.length === 0) throw new OhttpPinError('OHTTP_CONFIG_EMPTY')
  const pinned = parsePin(pinnedRaw)
  const pinnedIds = Object.keys(pinned).map(Number)
  const byId = new Map(configs.map((config) => [config.keyId, config]))

  const nextPin: PinMap = {}
  const survivingPinned: OhttpKeyConfig[] = []

  for (const id of pinnedIds) {
    const config = byId.get(id)
    if (!config) continue
    const digest = await digestPublicKey(config.publicKey)
    if (digest !== pinned[String(id)]) {
      throw new OhttpPinError('OHTTP_CONFIG_CHANGED')
    }
    nextPin[String(id)] = digest
    survivingPinned.push(config)
  }

  if (survivingPinned.length > 0) {
    const chosen = highestByKeyId(survivingPinned)
    const pinJson = JSON.stringify(nextPin)
    return { keyId: chosen.keyId, pinJson, changed: pinJson !== (pinnedRaw ?? '') }
  }

  const chosen = highestByKeyId(configs)
  const pinJson = JSON.stringify({
    [String(chosen.keyId)]: await digestPublicKey(chosen.publicKey)
  })
  return { keyId: chosen.keyId, pinJson, changed: pinJson !== (pinnedRaw ?? '') }
}
