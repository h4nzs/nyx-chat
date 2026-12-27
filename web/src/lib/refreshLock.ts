// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { isSwMutexAvailable, withSwMutex } from './swMutexClient'
import { createLogger } from './logger'

const logger = createLogger('lib/refreshLock')

// One refresh at a time: parallel 401s would rotate the family and revoke it.
const LOCK_NAME = 'nyx:auth-refresh'
const SW_MUTEX_ACQUIRE_TIMEOUT_MS = 20_000
const FALLBACK_KEY = 'nyx_refresh_lock'
const FALLBACK_STALE_MS = 10000
const FALLBACK_POLL_MS = 30

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export async function runExclusive<T>(fn: () => Promise<T>): Promise<T> {
  const locks = navigator.locks
  if (locks) {
    return locks.request(LOCK_NAME, async () => fn())
  }

  if (isSwMutexAvailable()) {
    const result = await withSwMutex(LOCK_NAME, fn, {
      timeoutMs: SW_MUTEX_ACQUIRE_TIMEOUT_MS
    })
    if (result.ok) return result.value
    logger.warn('[refreshLock] SW mutex failed/timeout — falling back to localStorage.')
  }

  const token = crypto.randomUUID()
  const now = Date.now()
  const ownedValue = `${token}|${now}`

  while (true) {
    const raw = localStorage.getItem(FALLBACK_KEY)
    if (raw) {
      const [, ts] = raw.split('|')
      const heldAt = ts ? Number(ts) : 0
      if (Date.now() - heldAt < FALLBACK_STALE_MS) {
        await sleep(FALLBACK_POLL_MS)
        continue
      }
    }

    localStorage.setItem(FALLBACK_KEY, ownedValue)
    await sleep(0)
    if (localStorage.getItem(FALLBACK_KEY) === ownedValue) {
      await sleep(0)
      if (localStorage.getItem(FALLBACK_KEY) === ownedValue) break
    }
  }

  try {
    return await fn()
  } finally {
    if (localStorage.getItem(FALLBACK_KEY) === ownedValue) {
      localStorage.removeItem(FALLBACK_KEY)
    }
  }
}
