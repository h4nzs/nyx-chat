// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { BrowserRouter, Routes, Route, Navigate, useNavigate, useLocation } from 'react-router-dom'
import { useEffect, useState, useCallback, useRef, Suspense, lazy } from 'react'
import { Toaster, useToasterStore, toast } from 'react-hot-toast'
import { FiLogOut, FiSettings } from 'react-icons/fi'
import { MotionConfig, motion } from 'framer-motion'

const Login = lazy(() => import('./pages/Login'))
const Register = lazy(() => import('./pages/Register'))
const Restore = lazy(() => import('./pages/Restore'))
const Chat = lazy(() => import('./pages/Chat'))
const SettingsPage = lazy(() => import('./pages/SettingsPage'))
const KeyManagementPage = lazy(() => import('./pages/KeyManagementPage'))
const SessionManagerPage = lazy(() => import('./pages/SessionManagerPage'))
const PrivacyStatusPage = lazy(() => import('./pages/PrivacyStatusPage'))
const ProfilePage = lazy(() => import('./pages/ProfilePage'))
const ConnectPage = lazy(() => import('./pages/ConnectPage'))
const LinkDevicePage = lazy(() => import('./pages/LinkDevicePage'))
const PqDeviceBenchPage = lazy(() => import('./pages/PqDeviceBenchPage'))
const UsernameLinkPage = lazy(() => import('./pages/UsernameLinkPage'))
const NotFoundPage = lazy(() => import('./pages/NotFoundPage'))
const BurnerChat = lazy(() => import('./pages/BurnerChat'))

const isDropRoute = (pathname: string) => pathname.replace(/\/+$/, '') === '/drop'

import ProtectedRoute from './components/ProtectedRoute'
import ErrorBoundary from './components/ErrorBoundary'
import PrivacyCloak from './components/PrivacyCloak'
import { Spinner } from './components/Spinner'
import { markPushVerified } from '@lib/pushVerifyState'
import { SystemBanner } from './components/SystemBanner'
import { MaintenancePage } from './pages/MaintenancePage'
import { ServerDownPage } from './pages/ServerDownPage'
import { ClientVersionRequiredPage } from './pages/ClientVersionRequiredPage'
import { reportKtAvailable, reportKtUnavailable } from './lib/ktAvailability'
import { api } from './lib/api'
import { applyDocumentTheme } from '@utils/theme'

// ConfirmModal stays in the main bundle: as a lazy chunk its Suspense path failed to mount.
import ConfirmModal from '@components/ConfirmModal'

const UserInfoModal = lazy(() => import('@components/UserInfoModal'))
const PasswordPromptModal = lazy(() => import('@components/PasswordPromptModal'))
const ChatInfoModal = lazy(() => import('@components/ChatInfoModal'))
const DynamicIsland = lazy(() => import('@components/DynamicIsland'))
const CommandPalette = lazy(() => import('@components/CommandPalette'))
const ContextMenu = lazy(() => import('@components/ContextMenu'))
const CallOverlay = lazy(() => import('@components/CallOverlay'))
const SystemInitModal = lazy(() => import('@components/SystemInitModal'))

const ModalSuspense = ({ children }: { children: React.ReactNode }) => (
  <Suspense fallback={null}>{children}</Suspense>
)

import { useAuthStore } from './store/auth'
import { useThemeStore } from './store/theme'
import { useCommandPaletteStore } from './store/commandPalette'
import { useModalStore } from './store/modal'
import { useContextMenuStore } from './store/contextMenu'
import i18n from './i18n'
import { useCallStore } from './store/callStore'
import { useConversationStore } from './store/conversation'
import { useVerificationStore } from './store/verification'
import { onKtVerdictChange } from './lib/peerIdentityTrust'
import { useSystemStore } from './store/systemStore'
import { useGlobalShortcut } from './hooks/useGlobalShortcut'
import { useShallow } from 'zustand/react/shallow'

import { transportClient, connectSocket, disconnectSocket } from './lib/transportClient'
import { createLogger } from './lib/logger'

const logger = createLogger('App')

onKtVerdictChange(() => {
  const conversations = useConversationStore.getState().conversations
  if (conversations.length > 0) {
    void useVerificationStore.getState().loadInitialStatus(conversations)
  }
})

const LoadingScreen = () => (
  <div className="w-full h-dvh flex items-center justify-center bg-bg-main">
    <Spinner size="lg" />
  </div>
)

const PushLinkResolver = ({ children }: { children: React.ReactNode }) => {
  const { hash } = useLocation()
  const navigate = useNavigate()
  // The push token stays in the hash and is exchanged by POST, so it never reaches access logs.
  const pushToken = new URLSearchParams(hash.replace(/^#/, '')).get('push')
  const [failedToken, setFailedToken] = useState<string | null>(null)

  useEffect(() => {
    if (!pushToken) return
    let cancelled = false
    api<{ conversationId: string }>('/api/push/link', {
      method: 'POST',
      body: JSON.stringify({ token: pushToken })
    })
      .then(({ conversationId }) => {
        if (!cancelled && conversationId) navigate(`/chat/${conversationId}`, { replace: true })
      })
      .catch(() => {
        if (!cancelled) setFailedToken(pushToken)
      })
    return () => {
      cancelled = true
    }
  }, [pushToken, navigate])

  if (pushToken && failedToken !== pushToken) return <LoadingScreen />
  return <>{children}</>
}

const Home = () => {
  const { conversations, loading } = useConversationStore(
    useShallow((state) => ({
      conversations: state.conversations,
      loading: state.loading
    }))
  )

  if (loading) {
    return <LoadingScreen />
  }

  if (conversations.length > 0 && conversations[0]) {
    return <Navigate to={`/chat/${conversations[0].id}`} replace />
  }

  return <Chat />
}

const PageWrapper = ({
  children,
  noScroll = false
}: {
  children: React.ReactNode
  noScroll?: boolean
}) => (
  <motion.div
    initial={{ opacity: 0 }}
    animate={{ opacity: 1 }}
    exit={{ opacity: 0 }}
    transition={{ duration: 0.3 }}
    className={noScroll ? 'h-full w-full overflow-hidden' : 'h-full w-full overflow-y-auto'}
  >
    {children}
  </motion.div>
)

const AppContent = () => {
  const { theme, accent } = useThemeStore(useShallow((s) => ({ theme: s.theme, accent: s.accent })))
  const { bootstrap, logout, user, isBootstrapping, hasRestoredKeys } = useAuthStore(
    useShallow((s) => ({
      bootstrap: s.bootstrap,
      logout: s.logout,
      user: s.user,
      isBootstrapping: s.isBootstrapping,
      hasRestoredKeys: s.hasRestoredKeys
    }))
  )
  const openCommandPalette = useCommandPaletteStore((s) => s.open)
  const { addCommands, removeCommands } = useCommandPaletteStore(
    useShallow((s) => ({
      addCommands: s.addCommands,
      removeCommands: s.removeCommands
    }))
  )
  const navigate = useNavigate()
  const location = useLocation()
  const previousPathRef = useRef(location.pathname)

  useEffect(() => {
    const applyTitle = () => {
      const path = location.pathname
      if (path.startsWith('/login') || path.startsWith('/register')) return
      const routes: Array<[string, string]> = [
        ['/settings', 'settings'],
        ['/profile', 'profile'],
        ['/connect', 'connect'],
        ['/link', 'link'],
        ['/restore', 'restore'],
        ['/burner', 'burner'],
        ['/privacy', 'privacy'],
        ['/chat', 'chat']
      ]
      const match = routes.find(([prefix]) => path.startsWith(prefix))
      document.title = match ? `${i18n.t(`common:page_titles.${match[1]}`)} · NYX` : 'NYX'
    }
    applyTitle()
    i18n.on('languageChanged', applyTitle)
    return () => i18n.off('languageChanged', applyTitle)
  }, [location.pathname])

  useEffect(() => {
    const previousPath = previousPathRef.current
    previousPathRef.current = location.pathname
    if (previousPath === location.pathname) return
    if (location.pathname.startsWith('/login') || location.pathname.startsWith('/register')) return

    const frame = requestAnimationFrame(() => {
      const target =
        document.getElementById('main-content') ??
        document.querySelector<HTMLElement>('main h1, main [data-page-heading], h1')
      if (!target) return
      target.setAttribute('tabindex', '-1')
      target.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [location.pathname])

  const { isConfirmOpen, isProfileModalOpen, isPasswordPromptOpen, isChatInfoModalOpen } =
    useModalStore(
      useShallow((s) => ({
        isConfirmOpen: s.isConfirmOpen,
        isProfileModalOpen: s.isProfileModalOpen,
        isPasswordPromptOpen: s.isPasswordPromptOpen,
        isChatInfoModalOpen: s.isChatInfoModalOpen
      }))
    )
  const isContextMenuOpen = useContextMenuStore((s) => s.isOpen)
  const isCallActive = useCallStore((s) => s.callState !== 'idle')

  const { maintenance, serverUnreachable, checkStatus } = useSystemStore(
    useShallow((s) => ({
      maintenance: s.maintenance,
      serverUnreachable: s.serverUnreachable,
      checkStatus: s.checkStatus
    }))
  )

  useEffect(() => {
    checkStatus()
    const interval = setInterval(checkStatus, 60000)
    const handleOnline = () => void checkStatus()
    window.addEventListener('online', handleOnline)
    return () => {
      clearInterval(interval)
      window.removeEventListener('online', handleOnline)
    }
  }, [checkStatus])

  useEffect(() => {
    if (!user) return
    let mounted = true
    Promise.all([
      import('@lib/coverTraffic'),
      import('@store/message'),
      import('@store/connection'),
      import('@store/settings')
    ])
      .then(async ([cover, msgStore, connStore, settingsMod]) => {
        if (!mounted) return
        const scheduler = cover.getCoverScheduler((conversationId) => {
          msgStore.useMessageStore.getState().sendCoverTraffic(conversationId)
        })
        scheduler.updatePreferences({
          isTransportConnected: () => connStore.useConnectionStore.getState().status === 'connected'
        })
        const { coverTrafficMaximumGroups, coverTrafficMasterEnabled } =
          settingsMod.useSettingsStore.getState()
        // Cover traffic is client-local: the server must never learn which conversation runs it.
        scheduler.updatePreferences({
          masterEnabled: coverTrafficMasterEnabled,
          maximumGroups: new Set(coverTrafficMaximumGroups)
        })
        const convMod = await import('@store/conversation')
        const armFromStore = () => {
          const { coverTrafficMaximumGroups: currentMax } = settingsMod.useSettingsStore.getState()
          scheduler.updatePreferences({ maximumGroups: new Set(currentMax) })
          const { conversations } = convMod.useConversationStore.getState()
          scheduler.sync(cover.collectCoverArmedIds(currentMax, conversations))
        }
        armFromStore()
        convMod.useConversationStore.subscribe(armFromStore)
      })
      .catch((e) => logger.warn('[T4] Cover scheduler init failed:', e))
    return () => {
      mounted = false
    }
  }, [user])

  useEffect(() => {
    const handleSwMessage = (event: MessageEvent) => {
      const data = event.data as {
        type?: unknown
        url?: unknown
        endpoint?: unknown
        challenge?: unknown
      } | null
      if (data?.type === 'NYX_MAILBOX_PUSH') {
        void import('@lib/mailboxDelivery')
          .then(({ markMailboxActive, pollMailboxNow }) => {
            markMailboxActive()
            pollMailboxNow()
          })
          .catch(() => {})
        return
      }
      if (data?.type === 'NYX_PUSH_RESUBSCRIBE') {
        void import('@lib/pushSubscription')
          .then(({ renewPushSubscription }) => renewPushSubscription())
          .catch(() => {})
        return
      }
      if (data?.type === 'NYX_PUSH_CHALLENGE') {
        if (typeof data.endpoint !== 'string' || typeof data.challenge !== 'string') return
        if (transportClient.connected) {
          transportClient.sendEvent('push:verify', {
            endpoint: data.endpoint,
            challenge: data.challenge
          })
          markPushVerified()
        }
        return
      }
      if (!data || data.type !== 'PWA_ROUTER_NAVIGATE') return
      const url = data.url
      if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//')) return
      navigate(url)
    }

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', handleSwMessage)
    }

    return () => {
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener('message', handleSwMessage)
      }
    }
  }, [navigate])

  const settingsAction = useCallback(() => navigate('/settings'), [navigate])

  const logoutAction = useCallback(() => {
    logout()
    disconnectSocket()
  }, [logout])

  useGlobalShortcut(['Control', 'k'], openCommandPalette)
  useGlobalShortcut(['Meta', 'k'], openCommandPalette)

  const { toasts } = useToasterStore()
  const MAX_TOASTS = 3

  useEffect(() => {
    toasts
      .filter((t) => t.visible)
      .filter((_, i) => i >= MAX_TOASTS)
      .forEach((t) => {
        toast.dismiss(t.id)
      })
  }, [toasts])

  useEffect(() => {
    const handleStoragePruned = (event: Event) => {
      const count = (event as CustomEvent<{ count?: number }>).detail?.count ?? 0
      if (count <= 0) return
      toast(i18n.t('common:storage_pruned', { count }), { icon: '🧹', duration: 6000 })
    }
    window.addEventListener('nyx:storage-pruned', handleStoragePruned)
    return () => window.removeEventListener('nyx:storage-pruned', handleStoragePruned)
  }, [])

  useEffect(() => {
    const commands = [
      {
        id: 'settings',
        name: 'Settings',
        action: settingsAction,
        icon: <FiSettings />,
        section: 'Navigation',
        keywords: 'preferences options configuration'
      },
      {
        id: 'logout',
        name: 'Logout',
        action: logoutAction,
        icon: <FiLogOut />,
        section: 'General',
        keywords: 'sign out exit leave'
      }
    ]
    addCommands(commands)
    return () => removeCommands(commands.map((c) => c.id))
  }, [addCommands, removeCommands, settingsAction, logoutAction])

  const isDeviceFlow = useCallback((pathname: string) => {
    return pathname.startsWith('/link')
  }, [])

  useEffect(() => {
    const initAuth = async () => {
      if (isDropRoute(window.location.pathname)) {
        useAuthStore.setState({ isBootstrapping: false })
        return
      }
      try {
        await bootstrap()

        const { user, accessToken, silentRefresh, logout } = useAuthStore.getState()
        const isGuest = user?.role === 'GUEST' || user?.id?.startsWith('guest_')
        if (user && !accessToken && !isGuest) {
          const success = await silentRefresh()
          if (!success) {
            logout()
          }
        }
      } catch (e) {
        logger.info('Bootstrap error (normal for guests):', e)
      }
    }
    initAuth()
  }, [bootstrap])

  useEffect(() => {
    if (!user || !hasRestoredKeys) return
    void import('@lib/backupReminder').then(({ showBackupReminderIfDue }) =>
      showBackupReminderIfDue(Date.now(), {
        message: i18n.t('common:backup_reminder.message', {
          defaultValue:
            'Your encrypted backup is overdue. Export a new .nyxbak copy from Settings → Data.'
        }),
        actionText: i18n.t('common:backup_reminder.action', { defaultValue: 'Open Data' })
      })
    )
  }, [user, hasRestoredKeys])

  useEffect(() => {
    if (isDeviceFlow(location.pathname)) {
      return
    }
    if (user && useAuthStore.getState().hasRestoredKeys) {
      let cancelled = false
      void import('./lib/socketListeners').then(({ initSocketListeners }) => {
        if (cancelled) return
        initSocketListeners()
        connectSocket()
      })
      import('./lib/webrtc').then(({ initWebRTCListeners }) => {
        if (!cancelled) initWebRTCListeners()
      })
      return () => {
        cancelled = true
      }
    }
    if (!isDropRoute(location.pathname) && !isDeviceFlow(location.pathname)) {
      disconnectSocket()
    }
  }, [user, location.pathname, isDeviceFlow])

  useEffect(() => {
    let cancelled = false
    let stop: (() => void) | undefined
    void (async () => {
      const [{ onDbBroadcast }, { useMessageStore }] = await Promise.all([
        import('@lib/dbBroadcast'),
        import('./store/message')
      ])
      if (cancelled) return
      stop = onDbBroadcast((event) => {
        void useConversationStore.getState().loadConversations()
        const path = window.location.pathname
        if (!path.startsWith('/chat/')) return
        const openId = path.slice('/chat/'.length).split('/')[0]
        if (!openId) return
        if (event.conversationId !== null && event.conversationId !== openId) return
        void useMessageStore.getState().loadMessagesForConversation(openId)
      })
    })()
    return () => {
      cancelled = true
      stop?.()
    }
  }, [])

  useEffect(() => {
    if (!user || !hasRestoredKeys) return

    let cancelled = false
    let stop: (() => void) | undefined
    let stopGossipListener: (() => void) | undefined

    void (async () => {
      try {
        const { loadStoredAnchor, onKtSplitView } = await import('@lib/ktGossip')
        await loadStoredAnchor()
        if (cancelled) return
        stopGossipListener = onKtSplitView((record) => {
          logger.warn('[KT] Split-view tree head detected:', record)
          toast(
            i18n.t('chat:banners.kt_split_view', {
              defaultValue:
                'Key Transparency: two clients saw different tree heads for the same tree size. This should never happen — verify your contacts.'
            }),
            { icon: '⚠️', duration: 10000 }
          )
        })
      } catch (error) {
        logger.warn('[KT] Gossip anchor cannot be loaded:', error)
      }
    })()

    void (async () => {
      try {
        const [{ startKtMonitorLoop }, { monitorKeyTransparency }] = await Promise.all([
          import('@lib/ktMonitoring'),
          import('@lib/ktBundleProof')
        ])
        if (cancelled) return
        stop = startKtMonitorLoop({
          run: async () => {
            try {
              const outcome = await monitorKeyTransparency()
              reportKtAvailable()
              return outcome
            } catch (error) {
              reportKtUnavailable(error)
              throw error
            }
          },
          onChanged: (changes) => {
            toast(
              i18n.t('chat:banners.kt_key_rotation', {
                count: changes.length,
                defaultValue: 'Key Transparency: a contact key rotation was published in the log.'
              }),
              { icon: '🔐', duration: 6000 }
            )
          },
          onError: (error) => {
            logger.warn('[KT] Monitor step failed (loop keeps running):', error)
          }
        })
      } catch (error) {
        logger.warn('[KT] Monitor loop cannot start:', error)
      }
    })()

    return () => {
      cancelled = true
      stop?.()
      stopGossipListener?.()
    }
  }, [user, hasRestoredKeys])

  useEffect(() => {
    if (!user || !hasRestoredKeys) return

    let cancelled = false
    let stop: (() => void) | undefined
    void (async () => {
      try {
        const { startGroupEpochLoop, resumePendingGroupRotations } =
          await import('@lib/groupEpochRotation')
        if (cancelled) return
        void resumePendingGroupRotations().catch((error) => {
          logger.warn('[Epoch] Pending rotation cannot be completed:', error)
        })
        stop = startGroupEpochLoop()
      } catch (error) {
        logger.warn('[Epoch] Group era rotation loop cannot start:', error)
      }
    })()

    return () => {
      cancelled = true
      stop?.()
    }
  }, [user, hasRestoredKeys])

  useEffect(() => {
    if (!user || !hasRestoredKeys) return
    void import('./store/message')
      .then(({ recoverPendingVaultBatches }) => recoverPendingVaultBatches())
      .catch((error) => logger.warn('[Vault] Pending batch recovery failed:', error))
    let cancelled = false
    let timer: ReturnType<typeof setInterval> | undefined
    void import('@lib/socketListeners')
      .then(({ replayCachedInboundEnvelopes, INBOUND_REPLAY_INTERVAL_MS }) => {
        if (cancelled) return
        void replayCachedInboundEnvelopes()
        timer = setInterval(() => {
          void replayCachedInboundEnvelopes()
        }, INBOUND_REPLAY_INTERVAL_MS)
      })
      .catch((error) => logger.warn('[Inbound] Cached envelope replay setup failed:', error))
    return () => {
      cancelled = true
      if (timer) clearInterval(timer)
    }
  }, [user, hasRestoredKeys])

  useEffect(() => {
    const flushIncoming = () => {
      void import('./store/message')
        .then(({ flushAllIncomingBatches }) => flushAllIncomingBatches())
        .catch((error) => logger.warn('[Incoming] Flush on page hide failed:', error))
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushIncoming()
    }
    window.addEventListener('pagehide', flushIncoming)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('pagehide', flushIncoming)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [])

  useEffect(() => {
    if (!user || !hasRestoredKeys) return

    let cancelled = false
    let stop: (() => void) | undefined
    void (async () => {
      try {
        const { startMailboxDeliveryLoop } = await import('@lib/mailboxDelivery')
        if (cancelled) return
        stop = startMailboxDeliveryLoop()
      } catch (error) {
        logger.warn('[Mailbox] Sealed mailbox loop cannot start:', error)
      }
    })()

    return () => {
      cancelled = true
      stop?.()
    }
  }, [user, hasRestoredKeys])

  useEffect(() => {
    if (!user || !hasRestoredKeys) return
    let cancelled = false
    void (async () => {
      try {
        const { autoRetryLinkedHistory } = await import('@lib/linkHistoryRetry')
        if (cancelled) return
        const outcome = await autoRetryLinkedHistory()
        if (cancelled || !outcome) return
        if (outcome.status === 'imported' && outcome.records > 0) {
          toast.success(i18n.t('common:link_history_restored', { count: outcome.records }))
        }
      } catch (error) {
        logger.warn('[Link] Automatic history import attempt failed:', error)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [user, hasRestoredKeys])

  useEffect(() => {
    applyDocumentTheme(theme, accent)
  }, [theme, accent])

  useEffect(() => {
    let resyncTimer: ReturnType<typeof setTimeout> | undefined
    let resyncInFlight = false
    let lastResyncAt = 0
    const RESYNC_MIN_INTERVAL_MS = 30_000

    const scheduleResync = () => {
      if (resyncTimer || resyncInFlight) return
      const wait = Math.max(0, RESYNC_MIN_INTERVAL_MS - (Date.now() - lastResyncAt))
      resyncTimer = setTimeout(() => {
        resyncTimer = undefined
        if (resyncInFlight || document.visibilityState !== 'visible') return
        const { user } = useAuthStore.getState()
        if (!user) return
        resyncInFlight = true
        lastResyncAt = Date.now()
        useConversationStore
          .getState()
          .resyncState()
          .catch((err) => {
            logger.error('❌ Error during resync:', err)
          })
          .finally(() => {
            resyncInFlight = false
          })
      }, wait)
    }

    const handleVisibilityChange = async () => {
      if (isDeviceFlow(location.pathname)) {
        return
      }

      const socket = transportClient

      if (document.visibilityState === 'visible') {
        const { user, accessToken, silentRefresh } = useAuthStore.getState()

        if (user && !accessToken) {
          await silentRefresh()
        }

        if (!socket?.connected) {
          if (user && useAuthStore.getState().hasRestoredKeys) {
            connectSocket()
          }
        }

        if (user) {
          scheduleResync()
          void import('@lib/mailboxDelivery')
            .then(({ markMailboxActive }) => markMailboxActive())
            .catch(() => {})
        }
      } else if (document.visibilityState === 'hidden') {
        const { privacyCloak } = await import('./store/settings').then((m) =>
          m.useSettingsStore.getState()
        )

        if (privacyCloak && document.visibilityState === 'hidden') {
          useAuthStore.getState().lockApp()
        }
      }
    }

    const handleFocus = () => {
      if (document.visibilityState === 'visible') void handleVisibilityChange()
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)
    window.addEventListener('focus', handleFocus)

    return () => {
      if (resyncTimer) clearTimeout(resyncTimer)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.removeEventListener('focus', handleFocus)
    }
  }, [user, location.pathname, isDeviceFlow])

  if (maintenance && !serverUnreachable) {
    return <MaintenancePage onRetry={checkStatus} />
  }

  return (
    <MotionConfig reducedMotion="user">
      <>
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100000] focus:rounded-lg focus:bg-bg-surface focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-text-primary focus:shadow-neu-flat focus:outline-none focus:ring-2 focus:ring-accent"
        >
          {i18n.t('common:actions.skip_to_content')}
        </a>
        <ClientVersionRequiredPage />
        {serverUnreachable && <ServerDownPage onRetry={checkStatus} />}
        <Toaster
          position="top-center"
          reverseOrder={false}
          containerStyle={{ zIndex: 99999 }}
          toastOptions={{
            duration: 5000,
            className: 'glass-toast',
            style: {
              background: 'var(--bg-surface)',
              color: 'var(--text-primary)',
              border: '1px solid var(--border)',
              boxShadow: 'var(--shadow-neu-flat)'
            },
            success: {
              duration: 3000,
              iconTheme: {
                primary: 'var(--color-accent, #3b82f6)',
                secondary: '#fff'
              }
            },
            error: {
              iconTheme: {
                primary: '#ef4444',
                secondary: '#fff'
              }
            }
          }}
        />

        <PrivacyCloak />

        <ErrorBoundary>
          <ModalSuspense>
            <CommandPalette />
          </ModalSuspense>
          {isConfirmOpen && <ConfirmModal />}
          <ModalSuspense>{isProfileModalOpen && <UserInfoModal />}</ModalSuspense>
          <ModalSuspense>{isPasswordPromptOpen && <PasswordPromptModal />}</ModalSuspense>
          <ModalSuspense>{isChatInfoModalOpen && <ChatInfoModal />}</ModalSuspense>
          <ModalSuspense>
            <DynamicIsland />
          </ModalSuspense>
          <ModalSuspense>{isContextMenuOpen && <ContextMenu />}</ModalSuspense>
          <ModalSuspense>{isCallActive && <CallOverlay />}</ModalSuspense>
          <ModalSuspense>
            <SystemInitModal />
          </ModalSuspense>

          <Suspense fallback={<LoadingScreen />}>
            <div className="w-full h-dvh max-w-[1920px] mx-auto relative shadow-2xl overflow-hidden bg-bg-main flex flex-col pt-safe">
              <SystemBanner />

              <div
                id="main-content"
                tabIndex={-1}
                className="flex-1 w-full overflow-hidden relative focus:outline-none"
              >
                <Routes>
                  <Route
                    path="/"
                    element={
                      isBootstrapping ? (
                        <LoadingScreen />
                      ) : user && hasRestoredKeys ? (
                        <Navigate to="/chat" replace />
                      ) : (
                        <Navigate to="/login" replace />
                      )
                    }
                  />
                  <Route
                    path="/login"
                    element={
                      isBootstrapping ? (
                        <LoadingScreen />
                      ) : user && hasRestoredKeys ? (
                        <Navigate to="/chat" replace />
                      ) : (
                        <PageWrapper>
                          <Login />
                        </PageWrapper>
                      )
                    }
                  />
                  <Route
                    path="/register"
                    element={
                      isBootstrapping ? (
                        <LoadingScreen />
                      ) : (
                        <PageWrapper>
                          <Register />
                        </PageWrapper>
                      )
                    }
                  />
                  <Route
                    path="/restore"
                    element={
                      <PageWrapper>
                        <Restore />
                      </PageWrapper>
                    }
                  />
                  <Route
                    path="/link"
                    element={
                      <PageWrapper>
                        <LinkDevicePage />
                      </PageWrapper>
                    }
                  />
                  <Route
                    path="/bench/pq"
                    element={
                      <PageWrapper>
                        <PqDeviceBenchPage />
                      </PageWrapper>
                    }
                  />
                  <Route
                    path="/drop"
                    element={
                      <PageWrapper noScroll={true}>
                        <BurnerChat />
                      </PageWrapper>
                    }
                  />

                  <Route element={<ProtectedRoute />}>
                    <Route
                      path="/chat"
                      element={
                        <PageWrapper noScroll={true}>
                          <PushLinkResolver>
                            <Home />
                          </PushLinkResolver>
                        </PageWrapper>
                      }
                    />
                    <Route
                      path="/chat/:conversationId"
                      element={
                        <PageWrapper noScroll={true}>
                          <Chat />
                        </PageWrapper>
                      }
                    />

                    <Route
                      path="/settings"
                      element={
                        <PageWrapper>
                          <SettingsPage />
                        </PageWrapper>
                      }
                    />
                    <Route
                      path="/settings/keys"
                      element={
                        <PageWrapper>
                          <KeyManagementPage />
                        </PageWrapper>
                      }
                    />
                    <Route
                      path="/settings/sessions"
                      element={
                        <PageWrapper>
                          <SessionManagerPage />
                        </PageWrapper>
                      }
                    />
                    <Route
                      path="/settings/privacy"
                      element={
                        <PageWrapper>
                          <PrivacyStatusPage />
                        </PageWrapper>
                      }
                    />

                    <Route
                      path="/profile/:userId"
                      element={
                        <PageWrapper>
                          <ProfilePage />
                        </PageWrapper>
                      }
                    />
                    <Route
                      path="/connect"
                      element={
                        <PageWrapper>
                          <ConnectPage />
                        </PageWrapper>
                      }
                    />
                    <Route
                      path="/u/:hashId"
                      element={
                        <PageWrapper>
                          <UsernameLinkPage />
                        </PageWrapper>
                      }
                    />
                  </Route>

                  <Route
                    path="*"
                    element={
                      <PageWrapper>
                        <NotFoundPage />
                      </PageWrapper>
                    }
                  />
                </Routes>
              </div>
            </div>
          </Suspense>
        </ErrorBoundary>
      </>
    </MotionConfig>
  )
}

export default function App() {
  return (
    <BrowserRouter>
      <AppContent />
    </BrowserRouter>
  )
}
