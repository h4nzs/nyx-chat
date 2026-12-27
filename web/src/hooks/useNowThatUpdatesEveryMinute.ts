// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useState } from 'react'

const MINUTE_MS = 60_000
const listeners = new Set<() => void>()
let timer: ReturnType<typeof setInterval> | undefined

export function useNowThatUpdatesEveryMinute(): number {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const update = () => setNow(Date.now())
    update()
    listeners.add(update)
    if (timer === undefined) {
      timer = setInterval(() => {
        for (const listener of listeners) listener()
      }, MINUTE_MS)
    }

    return () => {
      listeners.delete(update)
      if (listeners.size === 0 && timer !== undefined) {
        clearInterval(timer)
        timer = undefined
      }
    }
  }, [])

  return now
}
