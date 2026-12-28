// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

declare let self: ServiceWorkerGlobalScope

import {
  cleanupOutdatedCaches,
  precacheAndRoute,
  createHandlerBoundToURL
} from 'workbox-precaching'
import { NavigationRoute, registerRoute } from 'workbox-routing'
import { CacheFirst } from 'workbox-strategies'
import { ExpirationPlugin } from 'workbox-expiration'
import { clientsClaim } from 'workbox-core'
import { createMutexRegistry, handleMutexRequest, type MutexRequest } from './lib/swMutexCore'
import { createLogger } from './lib/logger'

const logger = createLogger('sw')

self.skipWaiting()
clientsClaim()

cleanupOutdatedCaches()

precacheAndRoute(self.__WB_MANIFEST)

registerRoute(
  ({ url }) => {
    if (url.origin !== self.location.origin) return false
    return url.pathname.endsWith('.wasm') || /^\/locales\/[^/]+\/[^/]+\.json$/.test(url.pathname)
  },
  new CacheFirst({
    cacheName: 'nyx-runtime-assets-v1',
    plugins: [new ExpirationPlugin({ maxEntries: 80, maxAgeSeconds: 30 * 24 * 60 * 60 })]
  })
)

try {
  registerRoute(
    // App shell fallback: navigation still works when the network or server is down.
    new NavigationRoute(createHandlerBoundToURL('/index.html'), {
      denylist: [/^\/api(\/|$)/, /^\/api-docs/, /^\/\.well-known\//, /^\/uploads\//]
    })
  )
} catch (err) {
  logger.warn('[sw] navigation fallback disabled:', err)
}

const mutexRegistry = createMutexRegistry()

self.addEventListener('message', (event: ExtendableMessageEvent) => {
  const data = event.data as { __nyxMutex?: boolean; id?: number; req?: MutexRequest } | undefined
  if (!data || data.__nyxMutex !== true || !data.req || typeof data.id !== 'number') return
  const response = handleMutexRequest(mutexRegistry, data.req)
  event.source?.postMessage({ ...response, id: data.id })
})

async function forwardVerificationChallenge(raw: unknown): Promise<void> {
  if (typeof raw !== 'string' || raw.length === 0) return
  const subscription = await self.registration.pushManager?.getSubscription()
  const endpoint = subscription?.endpoint
  if (!endpoint) return
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  for (const client of windows) {
    client.postMessage({ type: 'NYX_PUSH_CHALLENGE', endpoint, challenge: raw })
  }
}

self.addEventListener('pushsubscriptionchange', ((event: ExtendableEvent) => {
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      for (const client of windows) client.postMessage({ type: 'NYX_PUSH_RESUBSCRIBE' })
    })()
  )
}) as EventListener)

self.addEventListener('push', (event: PushEvent) => {
  if (!event.data) return

  event.waitUntil(
    (async () => {
      try {
        const data = event.data?.json()
        if (!data) return

        if (data.type === 'PUSH_VERIFY') {
          await forwardVerificationChallenge(data.data?.challenge)
          return
        }

        const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
        if (windows.some((client) => (client as WindowClient).visibilityState === 'visible')) {
          for (const client of windows) client.postMessage({ type: 'NYX_MAILBOX_PUSH' })
          return
        }

        let title = data.title || 'New message'
        let body = data.body || 'You have a new message'
        const pushToken = data.data?.pushToken

        if (data.type === 'ENCRYPTED_MESSAGE') {
          title = data.title || 'New secure message'
          body = data.body || 'You have a new end-to-end encrypted message'
        }

        const options: NotificationOptions = {
          body,
          icon: '/nyx.png',
          badge: '/nyx.png',
          data: {
            url: pushToken ? `/chat#push=${encodeURIComponent(pushToken)}` : '/chat'
          },
          tag: 'nyx-message',
          renotify: true,
          vibrate: [100, 50, 100]
        } as NotificationOptions

        await self.registration.showNotification(title, options)
      } catch (err) {
        logger.error('Error handling push event:', err)
      }
    })()
  )
})

function sameOriginPath(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return '/chat'
  try {
    const url = new URL(raw, self.location.origin)
    if (url.origin !== self.location.origin) return '/chat'
    return `${url.pathname}${url.search}${url.hash}`
  } catch {
    return '/chat'
  }
}

self.addEventListener('notificationclick', (event: NotificationEvent) => {
  event.notification.close()

  const targetPath = sameOriginPath(event.notification.data?.url)
  const targetUrl = new URL(targetPath, self.location.origin).href

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then(async (clientList) => {
        for (const client of clientList) {
          const clientUrl = new URL(client.url)

          if (clientUrl.origin === self.location.origin) {
            if ('focus' in client) {
              const focusedClient = await client.focus()

              focusedClient?.postMessage({
                type: 'PWA_ROUTER_NAVIGATE',
                url: targetPath
              })
              return
            }
          }
        }

        if (self.clients.openWindow) {
          await self.clients.openWindow(targetUrl)
        }
      })
  )
})
