// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { create } from 'zustand'
import { api } from '../lib/api'
import { isServerUnreachable } from '../lib/serverReachability'
import { createLogger } from '../lib/logger'

const logger = createLogger('store/systemStore')

interface Banner {
  active: boolean
  message: string
  type: 'info' | 'warning' | 'error'
  alertType?: string
  actionText?: string
  actionLink?: string
}

interface SystemStatusResponse {
  maintenance: boolean
  banner: Banner
}

interface SystemState extends SystemStatusResponse {
  serverUnreachable: boolean
  checkStatus: () => Promise<void>
  setBanner: (banner: Banner) => void
}

const STATUS_TIMEOUT_MS = 8_000
const CONFIRM_DELAY_MS = 2_500

const fetchStatus = () =>
  api<SystemStatusResponse>('/api/system/status', { timeoutMs: STATUS_TIMEOUT_MS })
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

let inflight: Promise<void> | null = null

export const useSystemStore = create<SystemState>((set) => {
  const run = async (): Promise<void> => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      set({ serverUnreachable: false })
      return
    }

    let data: SystemStatusResponse | undefined
    try {
      data = await fetchStatus()
    } catch (first) {
      if (!isServerUnreachable(first)) {
        logger.error('Failed to check system status', first)
        return
      }
      await sleep(CONFIRM_DELAY_MS)
      try {
        data = await fetchStatus()
      } catch (second) {
        if (isServerUnreachable(second)) set({ serverUnreachable: true })
        else logger.error('Failed to check system status', second)
        return
      }
    }

    set((state) => {
      if (!data?.banner) return { serverUnreachable: false }
      const isPersonalAlertActive = state.banner.active && state.banner.alertType !== undefined
      return {
        serverUnreachable: false,
        maintenance: data.maintenance,
        banner: data.banner.active
          ? data.banner
          : isPersonalAlertActive
            ? state.banner
            : data.banner
      }
    })
  }

  return {
    maintenance: false,
    serverUnreachable: false,
    banner: { active: false, message: '', type: 'info' },
    setBanner: (banner) => set({ banner }),
    checkStatus: () => {
      if (!inflight) {
        inflight = run().finally(() => {
          inflight = null
        })
      }
      return inflight
    }
  }
})
