// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { getKvStore } from './storage/appKv'
import { receiveLinkedHistory, type HistoryImportProgress } from './linkHistoryImport'
import { clearHistorySignerPin } from './historySignerPinStore'
import { createLogger } from './logger'

const logger = createLogger('lib/linkHistoryRetry')

export const HISTORY_RETRY_KEY = 'nyx_link_history_pending'

export type HistoryRetryOutcome =
  | { status: 'idle' }
  | { status: 'imported'; records: number; messages: number }
  | { status: 'expired' }
  | { status: 'failed'; error: unknown }

export async function markHistoryImportPending(): Promise<void> {
  try {
    await (await getKvStore()).put({ key: HISTORY_RETRY_KEY, value: true })
  } catch (error) {
    logger.warn('[Link] Failed to mark the pending history import:', error)
  }
}

export async function clearHistoryImportPending(): Promise<void> {
  try {
    await (await getKvStore()).delete(HISTORY_RETRY_KEY)
  } catch (error) {
    logger.warn('[Link] Failed to delete the history import marker:', error)
  }
}

export async function hasPendingHistoryImport(): Promise<boolean> {
  try {
    return (await (await getKvStore()).get(HISTORY_RETRY_KEY)) !== undefined
  } catch {
    return false
  }
}

let inFlight: Promise<HistoryRetryOutcome> | null = null
let autoAttempted = false

async function runRetry(opts?: {
  onProgress?: (progress: HistoryImportProgress) => void
}): Promise<HistoryRetryOutcome> {
  if (!(await hasPendingHistoryImport())) return { status: 'idle' }

  try {
    const result = await receiveLinkedHistory({ onProgress: opts?.onProgress })
    if (result === null) {
      await clearHistoryImportPending()
      await clearHistorySignerPin()
      return { status: 'expired' }
    }
    await clearHistoryImportPending()
    await clearHistorySignerPin()
    return { status: 'imported', records: result.records, messages: result.messages }
  } catch (error) {
    logger.warn('[Link] History import retry failed:', error)
    return { status: 'failed', error }
  }
}

export async function retryLinkedHistory(opts?: {
  onProgress?: (progress: HistoryImportProgress) => void
}): Promise<HistoryRetryOutcome> {
  if (inFlight) return inFlight
  inFlight = runRetry(opts).finally(() => {
    inFlight = null
  })
  return inFlight
}

export async function autoRetryLinkedHistory(opts?: {
  onProgress?: (progress: HistoryImportProgress) => void
}): Promise<HistoryRetryOutcome | null> {
  if (autoAttempted) return null
  autoAttempted = true
  return retryLinkedHistory(opts)
}

export function resetLinkHistoryRetryStateForTests(): void {
  inFlight = null
  autoAttempted = false
}
