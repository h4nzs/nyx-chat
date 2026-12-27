// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useRef } from 'react'

// Focus returns to the element that was active before `active` became true.
export function useRestoreFocus(active: boolean): void {
  const previousRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!active) return
    previousRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null

    return () => {
      const previous = previousRef.current
      previousRef.current = null
      if (!previous?.isConnected) return
      setTimeout(() => previous.focus(), 0)
    }
  }, [active])
}
