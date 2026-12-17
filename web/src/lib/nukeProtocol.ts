// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { isPlainObject } from '@utils/typeGuards'
import { closeDatabaseConnection } from './keychainDb'
import { clientVersionHeaders } from './clientVersion'

const settleWithin = async (task: Promise<unknown>, timeoutMs: number): Promise<void> => {
  await Promise.race([
    task.catch(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))
  ])
}

export const executeLocalWipe = async (redirectUrl: string = '/') => {
  try {
    console.warn('INITIATING NUCLEAR LOCAL WIPE...')

    // Revoke the server session, but never let a slow or unreachable server keep local
    // secrets on disk: the local wipe must finish within a bounded time.
    await settleWithin(
      (async () => {
        try {
          const { deleteCloudBackup } = await import('./backupTransport')
          await deleteCloudBackup()
        } catch (_e) {}

        try {
          const csrfRes = await fetch('/api/csrf-token', {
            credentials: 'include',
            headers: clientVersionHeaders(),
            signal: AbortSignal.timeout(3000)
          })
          const csrfData = (await csrfRes.json().catch(() => null)) as {
            csrfToken?: string
          } | null
          // HttpOnly cookies cannot be cleared by script, so the wipe asks the server first.
          await fetch('/api/auth/logout-all', {
            method: 'POST',
            credentials: 'include',
            headers: {
              ...clientVersionHeaders(),
              'CSRF-Token': csrfData?.csrfToken ?? '',
              'x-nyx-installation-id': localStorage.getItem('nyx_installation_id') ?? ''
            },
            signal: AbortSignal.timeout(3000)
          })
        } catch (_e) {}
      })(),
      5000
    )

    await settleWithin(closeDatabaseConnection(), 2000)

    try {
      const { clearBlobCache } = await import('@utils/blobCache')
      clearBlobCache()
    } catch (_e) {}

    try {
      const { clearSpqrStates } = await import('./spqrState')
      await settleWithin(clearSpqrStates(), 2000)
    } catch (_e) {}

    try {
      const { clearKtGossip } = await import('./ktGossip')
      await settleWithin(clearKtGossip(), 2000)
    } catch (_e) {}

    try {
      const { wipeOPFS } = await import('./opfsStorage')
      await settleWithin(wipeOPFS(), 2000)
    } catch (_e) {}

    try {
      const { keyVault, closeKeyVault } = await import('./storage/idbKv')
      await keyVault.clear()
      await closeKeyVault()
    } catch (_e) {}

    const databases = [
      'nyx_offline_queue',
      'nyx_shadow_vault',
      'NyxUnifiedDB',
      'nyx_keychain',
      'NyxDB'
    ]

    try {
      const savedUser = localStorage.getItem('user')
      if (savedUser) {
        const _parsedUser = JSON.parse(savedUser)
        const user = isPlainObject(_parsedUser) ? _parsedUser : null
        if (user?.id) {
          databases.push(`keychain-db-${user.id}`)
        }
      }
    } catch (_e) {}

    if (window.indexedDB && window.indexedDB.databases) {
      try {
        const dbs = await window.indexedDB.databases()
        dbs.forEach((db) => {
          if (db.name) databases.push(db.name)
        })
      } catch (_e) {}
    }

    import('./biometricUnlock')
      .then((m) => m.clearAllBioVaults())
      .catch(() => {
        localStorage.removeItem('nyx_bio_vault_v2')
        localStorage.removeItem('nyx_bio_vault')
      })

    localStorage.clear()
    sessionStorage.clear()

    try {
      const cookieNames = document.cookie
        .split(';')
        .map((c) => c.split('=')[0]?.trim())
        .filter(Boolean)
      for (const name of cookieNames) {
        for (const domain of ['', 'nyx.example', '.nyx.example']) {
          const domainPart = domain ? `; domain=${domain}` : ''
          document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/${domainPart}`
        }
      }
    } catch (_e) {}

    const uniqueDbs = Array.from(new Set(databases))
    for (const dbName of uniqueDbs) {
      console.log(`[Nuke] Deleting DB: ${dbName}`)
      const req = indexedDB.deleteDatabase(dbName)
      req.onblocked = () => {
        console.warn(
          `[Nuke] Database ${dbName} is still in use; deletion completes when the page closes.`
        )
      }
    }

    if (import.meta.env.PROD && 'serviceWorker' in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations()
      for (const registration of registrations) {
        await registration.unregister()
      }
    }

    if ('caches' in window) {
      const cacheNames = await caches.keys()
      for (const name of cacheNames) {
        await caches.delete(name)
      }
    }

    console.warn('LOCAL WIPE COMPLETE.')

    window.location.replace(redirectUrl)
  } catch (e) {
    console.error('Nuke partially failed, forcing reload:', e)
    window.location.replace(redirectUrl)
  }
}
