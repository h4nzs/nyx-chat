// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useRef, useState } from 'react'
import type { MinimalProfile } from '@nyx/shared'
import { searchProfilesByHash } from '@lib/userSearch'
import { createLogger } from '../lib/logger'

const logger = createLogger('hooks/useUserSearch')

// hashUsername takes about 1.1 s, so the stale-guard below keeps a late result from overwriting a newer one.
export const SEARCH_DEBOUNCE_MS = 600
export const MIN_QUERY_LENGTH = 3

interface UseUserSearchOptions {
  searchFn?: (query: string) => Promise<MinimalProfile[]>
}

export function useUserSearch(rawSearchTerm: string, options: UseUserSearchOptions = {}) {
  const { searchFn } = options
  const [results, setResults] = useState<MinimalProfile[]>([])
  const [isSearching, setIsSearching] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)

  // Only the newest seq may write state, and an identical in-flight query is not repeated.
  const seqRef = useRef(0)
  const inflightRef = useRef<Map<string, Promise<MinimalProfile[]>>>(new Map())
  const cacheRef = useRef<Map<string, MinimalProfile[]>>(new Map())

  const doSearch =
    searchFn ??
    (async (query: string) => {
      const { hashUsername } = await import('@lib/crypto-worker-proxy')
      const hashedQuery = await hashUsername(query)
      return searchProfilesByHash(hashedQuery)
    })

  useEffect(() => {
    const query = rawSearchTerm.trim()
    seqRef.current += 1
    const mySeq = seqRef.current

    if (query.length < MIN_QUERY_LENGTH) {
      setResults([])
      setIsSearching(false)
      setSearchError(null)
      return
    }

    const cached = cacheRef.current.get(query)
    if (cached) {
      cacheRef.current.delete(query)
      cacheRef.current.set(query, cached)
      setResults(cached)
      setIsSearching(false)
      setSearchError(null)
      return
    }

    setIsSearching(true)
    setSearchError(null)

    const timer = setTimeout(async () => {
      try {
        let pending = inflightRef.current.get(query)
        if (!pending) {
          pending = doSearch(query)
          inflightRef.current.set(query, pending)
        }
        const users = await pending
        inflightRef.current.delete(query)

        if (seqRef.current !== mySeq) return

        cacheRef.current.set(query, users)
        if (cacheRef.current.size > 20) {
          const oldest = cacheRef.current.keys().next().value
          if (oldest !== undefined) cacheRef.current.delete(oldest)
        }

        setResults(users)
      } catch (err) {
        if (seqRef.current !== mySeq) return
        logger.error('[useUserSearch] Search failed:', err)
        setResults([])
        setSearchError(err instanceof Error ? err.message : 'search_failed')
      } finally {
        inflightRef.current.delete(query)
        if (seqRef.current === mySeq) setIsSearching(false)
      }
    }, SEARCH_DEBOUNCE_MS)

    return () => clearTimeout(timer)
  }, [rawSearchTerm])

  return { results, isSearching, searchError }
}
