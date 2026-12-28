// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { Workbox } from 'workbox-window'

export const SW_RELOAD_MARKER = 'nyx:sw-reloaded'

export interface ServiceWorkerUpdateEffects {
  isUpdate: boolean
  alreadyReloaded: boolean
  resync: () => void
  reload: () => void
  markReloaded: () => void
}

export function handleServiceWorkerUpdate(effects: ServiceWorkerUpdateEffects): boolean {
  if (!effects.isUpdate) return false

  effects.resync()

  if (effects.alreadyReloaded) return false

  effects.markReloaded()
  effects.reload()
  return true
}

export function readReloadMarker(): boolean {
  try {
    return sessionStorage.getItem(SW_RELOAD_MARKER) === '1'
  } catch {
    return true
  }
}

export function writeReloadMarker(): void {
  try {
    sessionStorage.setItem(SW_RELOAD_MARKER, '1')
  } catch {}
}

export function registerServiceWorker() {
  if (!import.meta.env.PROD) return
  if ('serviceWorker' in navigator) {
    const wb = new Workbox('/sw.js')

    wb.addEventListener('activated', (event) => {
      handleServiceWorkerUpdate({
        isUpdate: event.isUpdate === true,
        alreadyReloaded: readReloadMarker(),
        resync: () => {
          void import('@store/conversation').then(({ useConversationStore }) =>
            useConversationStore.getState().resyncState()
          )
        },
        reload: () => window.location.reload(),
        markReloaded: writeReloadMarker
      })
    })

    wb.register()
  }
}
