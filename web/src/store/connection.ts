// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { create } from 'zustand'
import { authFetch } from '@lib/api'
import { createLogger } from '../lib/logger'

const logger = createLogger('store/connection')

type ConnectionStatus = 'connected' | 'disconnected' | 'connecting'

export interface Device {
  id: string
  isCurrent: boolean
  name: string
  lastActiveAt: string
  createdAt: string
}

interface ConnectionState {
  status: ConnectionStatus
  myDevices: Device[]
  hasFetchedDevices: boolean
  setStatus: (status: ConnectionStatus) => void
  fetchMyDevices: (force?: boolean) => Promise<Device[]>
}

let isFetchingDevices = false

let reconnectAttempts = 0
let reconnectTimer: ReturnType<typeof setTimeout> | null = null

const MAX_RECONNECT_DELAY_MS = 30000
const BASE_RECONNECT_DELAY_MS = 1000

function scheduleReconnect(status: () => ConnectionStatus) {
  if (reconnectTimer || document.visibilityState !== 'visible') return
  const exponential = Math.min(
    BASE_RECONNECT_DELAY_MS * 2 ** reconnectAttempts,
    MAX_RECONNECT_DELAY_MS
  )
  const jitter = Math.random() * 1000
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null
    const { useAuthStore } = await import('./auth')
    if (!useAuthStore.getState().accessToken) return
    if (document.visibilityState === 'visible' && status() === 'disconnected') {
      const { connectSocket } = await import('@lib/transportClient')
      connectSocket()
    }
  }, exponential + jitter)
}

export function clearReconnectTimer() {
  reconnectAttempts = 0
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
}

let visibilityListenerRegistered = false

function registerVisibilityListener() {
  if (visibilityListenerRegistered || typeof document === 'undefined') return
  visibilityListenerRegistered = true
  document.addEventListener('visibilitychange', () => {
    if (
      document.visibilityState === 'visible' &&
      useConnectionStore.getState().status === 'disconnected'
    ) {
      scheduleReconnect(() => useConnectionStore.getState().status)
    }
  })
}

export const useConnectionStore = create<ConnectionState>((set, get) => ({
  status: 'connecting',
  myDevices: [],
  hasFetchedDevices: false,

  setStatus: (status) => {
    set({ status })
    if (status === 'connected') {
      reconnectAttempts = 0
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      get().fetchMyDevices(true)
    } else if (status === 'disconnected') {
      reconnectAttempts++
      scheduleReconnect(() => get().status)
    }
  },

  fetchMyDevices: async (force = false) => {
    const { useAuthStore } = await import('./auth')
    const user = useAuthStore.getState().user

    if (!user || user.role === 'GUEST' || user.id.startsWith('guest_')) return []

    const { hasFetchedDevices, myDevices } = get()
    if (!force && hasFetchedDevices) return myDevices

    if (isFetchingDevices) {
      await new Promise((r) => setTimeout(r, 100))
      return get().myDevices
    }

    isFetchingDevices = true
    try {
      const devices = await authFetch<Device[]>('/api/users/me/devices')
      set({ myDevices: devices, hasFetchedDevices: true })
      return devices
    } catch (e) {
      logger.error('Failed to fetch devices:', e)
      return myDevices
    } finally {
      isFetchingDevices = false
    }
  }
}))

registerVisibilityListener()
