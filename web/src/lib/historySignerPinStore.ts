// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { getKvStore } from './storage/appKv'
import { createLogger } from './logger'

const logger = createLogger('lib/historySignerPinStore')

export const HISTORY_SIGNER_PIN_KEY = 'nyx_link_history_signer_pin'

const PIN_FORMAT = /^[A-Za-z0-9_-]{43}$/

export async function saveHistorySignerPin(pin: string): Promise<void> {
  if (!PIN_FORMAT.test(pin)) throw new Error('INVALID_HISTORY_SIGNER_PIN')
  try {
    await (await getKvStore()).put({ key: HISTORY_SIGNER_PIN_KEY, value: pin })
  } catch (error) {
    logger.warn('[Link] Failed to save the signing key pin:', error)
  }
}

export async function readHistorySignerPin(): Promise<string | null> {
  try {
    const stored = await (await getKvStore()).get(HISTORY_SIGNER_PIN_KEY)
    return typeof stored === 'string' && PIN_FORMAT.test(stored) ? stored : null
  } catch {
    return null
  }
}

export async function clearHistorySignerPin(): Promise<void> {
  try {
    await (await getKvStore()).delete(HISTORY_SIGNER_PIN_KEY)
  } catch (error) {
    logger.warn('[Link] Failed to remove the signing key pin:', error)
  }
}
