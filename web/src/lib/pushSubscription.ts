// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { isPushSupported } from './pushSupport'
import { transportClient } from './transportClient'
import { setMailboxPushSubscription } from './mailboxCredential'
import { urlBase64ToUint8Array } from '@utils/url'

const VAPID_PUBLIC_KEY = import.meta.env.VITE_VAPID_PUBLIC_KEY

export async function getReadyServiceWorker(
  timeoutMs = 1500
): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null
  return Promise.race([
    navigator.serviceWorker.ready,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs))
  ])
}

// Mobile browsers can rotate or drop a push subscription; renew it once per app open.
export async function getOrRenewPushSubscription(
  registration: ServiceWorkerRegistration
): Promise<PushSubscription | null> {
  const existing = await registration.pushManager.getSubscription()
  if (existing) return existing
  if (!isPushSupported() || !VAPID_PUBLIC_KEY || Notification.permission !== 'granted') return null
  if (localStorage.getItem('nyx_push_enabled') !== 'true') return null
  return registration.pushManager
    .subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY)
    })
    .catch(() => null)
}

export async function sendPushSubscriptionToServer(
  subscription: PushSubscription
): Promise<boolean> {
  const json = subscription.toJSON()
  if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) return false
  await setMailboxPushSubscription({
    endpoint: json.endpoint,
    p256dh: json.keys.p256dh,
    auth: json.keys.auth
  }).catch(() => {})
  localStorage.setItem('nyx_push_enabled', 'true')
  if (!transportClient?.connected) return false
  transportClient.sendEvent('push:subscribe', {
    endpoint: json.endpoint,
    keys: { p256dh: json.keys.p256dh, auth: json.keys.auth }
  })
  return true
}

// Called from the service worker `pushsubscriptionchange` message while the app is open.
export async function renewPushSubscription(): Promise<boolean> {
  if (!isPushSupported()) return false
  const registration = await getReadyServiceWorker(1500)
  if (!registration) return false
  const subscription = await getOrRenewPushSubscription(registration)
  if (!subscription) return false
  return sendPushSubscriptionToServer(subscription)
}
