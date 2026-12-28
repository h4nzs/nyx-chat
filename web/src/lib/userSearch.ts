// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { MinimalProfile } from '@nyx/shared'
import { api } from './api'
import { isRawIdentifierHash, oprfSearchEnabled, oprfSearchIndex } from './searchOprfClient'
import { PirError, pirEnabled, pirSearch } from './pirClient'
import { markPerf, measurePerf } from './perfMarks'

export interface UserSearchHit {
  id: string
  encryptedProfile?: string | null
  isVerified?: boolean
  pqPublicKey?: string | null
  signingKeyV2?: string | null
}

export const SEARCH_QUERY_SLOT_CHARS = 64
const BASE64URL_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

function randomPadChars(count: number, rng: () => number): string {
  let pad = ''
  for (let i = 0; i < count; i += 1) {
    const index = Math.floor(Math.min(1, Math.max(0, rng())) * BASE64URL_CHARS.length)
    pad += BASE64URL_CHARS[Math.min(BASE64URL_CHARS.length - 1, index)]
  }
  return pad
}

export function paddedSearchPath(hashedQuery: string, rng: () => number = Math.random): string {
  const fill = Math.max(0, SEARCH_QUERY_SLOT_CHARS - hashedQuery.length)
  return `/api/users/search?q=${encodeURIComponent(hashedQuery)}&pad=${randomPadChars(fill, rng)}`
}

export async function searchUsersByHash(hashedQuery: string): Promise<UserSearchHit[]> {
  markPerf('search:user:backend:start')
  try {
    let effectiveQuery = hashedQuery
    if (oprfSearchEnabled() && isRawIdentifierHash(hashedQuery)) {
      markPerf('search:user:oprf:start')
      effectiveQuery = await oprfSearchIndex(hashedQuery)
      markPerf('search:user:oprf:end')
      measurePerf('search:user:oprf', 'search:user:oprf:start', 'search:user:oprf:end')
    }
    if (pirEnabled()) {
      if (isRawIdentifierHash(hashedQuery) && !oprfSearchEnabled()) {
        throw new PirError('PIR_REQUIRES_OPRF')
      }
      markPerf('search:user:pir:start')
      const record = await pirSearch(effectiveQuery)
      markPerf('search:user:pir:end')
      measurePerf('search:user:pir', 'search:user:pir:start', 'search:user:pir:end')
      return record ? [record] : []
    }
    const path = paddedSearchPath(effectiveQuery)
    const { ohttpJson, ohttpServerAvailable } = await import('./ohttpClient')
    if (await ohttpServerAvailable()) {
      return ohttpJson<UserSearchHit[]>(path)
    }
    return api<UserSearchHit[]>(path)
  } finally {
    markPerf('search:user:backend:end')
    measurePerf('search:user:backend', 'search:user:backend:start', 'search:user:backend:end')
  }
}

export async function searchProfilesByHash(hashedQuery: string): Promise<MinimalProfile[]> {
  return (await searchUsersByHash(hashedQuery)) as unknown as MinimalProfile[]
}
