// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { keyVault } from '../lib/storage/idbKv'
import { createLogger } from '../lib/logger'

const logger = createLogger('utils/fingerprint')

const uuidv4 = () => crypto.randomUUID()

export async function getBrowserFingerprint(): Promise<string> {
  const signals = [
    navigator.userAgent,
    navigator.language,
    new Date().getTimezoneOffset(),
    screen.colorDepth,
    screen.width + 'x' + screen.height,
    navigator.hardwareConcurrency || 'unknown',
    navigator.deviceMemory || 'unknown',
    navigator.maxTouchPoints || 0,
    screen.availWidth + 'x' + screen.availHeight
  ].join('|')

  const msgUint8 = new TextEncoder().encode(signals)
  try {
    const hashBuffer = await crypto.subtle.digest('SHA-256', msgUint8)
    const hashArray = Array.from(new Uint8Array(hashBuffer))
    return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('')
  } catch (_e) {
    let hash = 5381
    for (let i = 0; i < msgUint8.length; i++) {
      hash = ((hash << 5) + hash + msgUint8[i]!) | 0
    }
    return 'fp_' + (hash >>> 0).toString(16).padStart(8, '0')
  }
}

export async function getPersistentInstallationId(): Promise<string> {
  try {
    const existing = await keyVault.get<string>('installation_id')
    if (existing && typeof existing === 'string') {
      return existing
    }

    const newId = `nyx_inst_${uuidv4()}`
    await keyVault.put({ key: 'installation_id', value: newId })
    return newId
  } catch (e) {
    logger.warn('[Fingerprint] Failed to access IndexedDB, falling back to LocalStorage:', e)
    let lsId = localStorage.getItem('nyx_installation_id')
    if (!lsId) {
      lsId = `nyx_ls_${uuidv4()}`
      localStorage.setItem('nyx_installation_id', lsId)
    }
    return lsId
  }
}

export async function getFullDeviceIdentity(): Promise<{
  fingerprint: string
  installationId: string
}> {
  const [fingerprint, installationId] = await Promise.all([
    getBrowserFingerprint(),
    getPersistentInstallationId()
  ])

  return { fingerprint, installationId }
}
