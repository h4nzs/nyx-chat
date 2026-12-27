// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import * as sodiumExports from 'libsodium-wrappers'
import { createLogger } from './logger'

const logger = createLogger('lib/sodiumInitializer')

const sodium = sodiumExports.default || sodiumExports

let isSodiumInitialized = false
let sodiumInitPromise: Promise<void> | null = null

export async function initializeSodium(): Promise<void> {
  if (isSodiumInitialized) {
    return
  }

  if (sodiumInitPromise) {
    await sodiumInitPromise
    return
  }

  sodiumInitPromise = sodium.ready
    .then(() => {
      isSodiumInitialized = true
    })
    .catch((error: unknown) => {
      logger.error('Failed to initialize libsodium:', error)
      sodiumInitPromise = null
      throw error
    })

  await sodiumInitPromise
}

export async function getSodium(): Promise<typeof sodium> {
  try {
    await initializeSodium()
    if (!isSodiumInitialized) {
      throw new Error('Libsodium failed to initialize')
    }
    return sodium
  } catch (error) {
    logger.error('Failed to initialize libsodium:', error)
    throw new Error(
      'Libsodium failed to initialize: ' +
        (error instanceof Error ? error.message : 'Unknown error'),
      { cause: error }
    )
  }
}

export function isSodiumReady(): boolean {
  return isSodiumInitialized
}
