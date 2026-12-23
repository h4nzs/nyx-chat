// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useState, useEffect, useCallback, useRef } from 'react'
import { transportClient } from '@lib/transportClient'
import { isPushSupported } from '@lib/pushSupport'
import {
  PUSH_VERIFY_STATE_EVENT,
  isPushVerificationPending,
  markPushVerificationPending,
  markPushVerified
} from '@lib/pushVerifyState'
import { urlBase64ToUint8Array } from '@utils/url'
import { setMailboxPushSubscription } from '@lib/mailboxCredential'
import toast from 'react-hot-toast'
import i18n from '../i18n'

const VAPID_PUBLIC_KEY = import.meta.env.VITE_VAPID_PUBLIC_KEY

async function getReadyServiceWorker(timeoutMs = 1500): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null
  return Promise.race([
    navigator.serviceWorker.ready,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs))
  ])
}

export function usePushNotifications() {
  const [permission, setPermission] = useState<NotificationPermission>(Notification.permission)
  const [isSubscribed, setIsSubscribed] = useState(() => {
    return localStorage.getItem('nyx_push_enabled') === 'true'
  })
  const [loading, setLoading] = useState(false)
  const [verificationPending, setVerificationPending] = useState(isPushVerificationPending)

  useEffect(() => {
    const sync = () => setVerificationPending(isPushVerificationPending())
    window.addEventListener(PUSH_VERIFY_STATE_EVENT, sync)
    return () => window.removeEventListener(PUSH_VERIFY_STATE_EVENT, sync)
  }, [])

  const mountedRef = useRef(true)
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current)
        retryTimerRef.current = null
      }
    }
  }, [])

  const sendSubscriptionToSocket = useCallback((subscription: PushSubscription) => {
    const socket = transportClient
    if (!socket || !transportClient.connected) {
      retryTimerRef.current = setTimeout(() => {
        if (!mountedRef.current) return
        const retrySocket = transportClient
        if (retrySocket && retrySocket.connected) {
          sendSubscriptionToSocket(subscription)
        }
      }, 2000)
      return
    }

    const subJSON = subscription.toJSON()
    if (subJSON.endpoint && subJSON.keys?.p256dh && subJSON.keys?.auth) {
      const mailboxSubscription = {
        endpoint: subJSON.endpoint,
        p256dh: subJSON.keys.p256dh,
        auth: subJSON.keys.auth
      }
      void setMailboxPushSubscription(mailboxSubscription).catch(() => {})
      transportClient.sendEvent('push:subscribe', {
        endpoint: subJSON.endpoint,
        keys: {
          p256dh: subJSON.keys.p256dh,
          auth: subJSON.keys.auth
        }
      })
    }
  }, [])

  useEffect(() => {
    // Gate on isPushSupported(): dev has no sw.js, and awaiting serviceWorker.ready freezes WebKit.
    if (isPushSupported()) {
      getReadyServiceWorker(1500).then((registration) => {
        if (!registration) return
        registration.pushManager.getSubscription().then((subscription) => {
          if (!mountedRef.current) return
          const hasSub = !!subscription
          setIsSubscribed(hasSub)

          if (hasSub) {
            localStorage.setItem('nyx_push_enabled', 'true')
            sendSubscriptionToSocket(subscription)
          } else {
            localStorage.removeItem('nyx_push_enabled')
          }
        })
      })
    }
  }, [sendSubscriptionToSocket])

  const subscribeToPush = useCallback(async () => {
    if (!isPushSupported()) {
      toast.error(
        i18n.t('errors:push_notifications_not_supported', 'Push notifications not supported')
      )
      return
    }

    if (!VAPID_PUBLIC_KEY) {
      console.error('VAPID Public Key is missing in .env')
      return
    }

    setLoading(true)
    try {
      const registration = await getReadyServiceWorker(2000)
      if (!registration) {
        toast.error(
          i18n.t('errors:push_notifications_not_supported', 'Push notifications not supported')
        )
        setLoading(false)
        return
      }
      const perm = await Notification.requestPermission()
      setPermission(perm)

      if (perm !== 'granted') {
        toast.error(
          i18n.t('errors:notification_permission_denied', 'Notification permission denied')
        )
        setLoading(false)
        return
      }

      const applicationServerKey = urlBase64ToUint8Array(VAPID_PUBLIC_KEY)

      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: applicationServerKey
      })

      if (mountedRef.current) {
        sendSubscriptionToSocket(subscription)
        setIsSubscribed(true)
        localStorage.setItem('nyx_push_enabled', 'true')
        markPushVerificationPending()
        toast.success(i18n.t('common:notifications_enabled', 'Notifications enabled!'))
      }
    } catch (error: unknown) {
      console.error('Failed to subscribe:', error)
      toast.error(
        i18n.t(
          'errors:failed_to_enable_notifications',
          `Failed to enable notifications: ${error instanceof Error ? error.message : 'Unknown error'}`,
          { error: error instanceof Error ? error.message : 'Unknown error' }
        )
      )
      if (mountedRef.current) {
        setIsSubscribed(false)
        localStorage.removeItem('nyx_push_enabled')
      }
    } finally {
      if (mountedRef.current) {
        setLoading(false)
      }
    }
  }, [sendSubscriptionToSocket])

  const unsubscribeFromPush = useCallback(async () => {
    if (!mountedRef.current) return
    setLoading(true)
    try {
      const registration = await getReadyServiceWorker(2000)
      const subscription = registration ? await registration.pushManager.getSubscription() : null

      if (subscription) {
        await subscription.unsubscribe()
      }

      void setMailboxPushSubscription(null).catch(() => {})
      if (mountedRef.current) {
        setIsSubscribed(false)
        localStorage.removeItem('nyx_push_enabled')
        markPushVerified()

        const socket = transportClient
        if (socket && transportClient.connected) {
          transportClient.sendEvent('push:unsubscribe')
        }

        toast.success(i18n.t('common:notifications_disabled', 'Notifications disabled'))
      }
    } catch (error) {
      console.error('Error unsubscribing', error)
      toast.error(
        i18n.t('errors:failed_to_disable_notifications', 'Failed to disable notifications')
      )
    } finally {
      if (mountedRef.current) {
        setLoading(false)
      }
    }
  }, [])

  return {
    permission,
    isSubscribed,
    verificationPending,
    loading,
    subscribeToPush,
    unsubscribeFromPush
  }
}
