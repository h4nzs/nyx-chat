// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { createLogger } from './logger'

const logger = createLogger('lib/refreshRetry')
export interface RefreshResult {
  accessToken: string
  [key: string]: unknown
}

export type RefreshFailureKind = 'auth' | 'transient'

export function classifyRefreshFailure(error: unknown): RefreshFailureKind {
  const status = (error as { status?: unknown } | null | undefined)?.status
  return status === 401 || status === 403 ? 'auth' : 'transient'
}

export async function refreshWithRetry(
  refreshOnce: () => Promise<unknown>,
  attempts = 3,
  backoffBaseMs = 400,
  onFailure?: (kind: RefreshFailureKind, error: unknown) => void
): Promise<RefreshResult | null> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const data = await refreshOnce()
      if (
        data &&
        typeof data === 'object' &&
        'accessToken' in data &&
        typeof (data as Record<string, unknown>).accessToken === 'string'
      ) {
        return data as RefreshResult
      }
      onFailure?.('transient', new Error('Refresh response without accessToken'))
    } catch (error) {
      const kind = classifyRefreshFailure(error)
      onFailure?.(kind, error)
      logger.debug('[Auth] Refresh attempt failed:', error instanceof Error ? error.message : error)
      if (kind === 'auth') return null
    }
    if (attempt < attempts - 1) {
      await new Promise((r) => setTimeout(r, backoffBaseMs * (attempt + 1)))
    }
  }
  return null
}
