// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, type ReactNode } from 'react'
import { useLocation } from 'react-router-dom'
import { Toaster } from 'react-hot-toast'
import { useShallow } from 'zustand/react/shallow'
import ErrorBoundary from './ErrorBoundary'
import PrivacyCloak from './PrivacyCloak'
import { SystemBanner } from './SystemBanner'
import { MaintenancePage } from '../pages/MaintenancePage'
import { ServerDownPage } from '../pages/ServerDownPage'
import { ClientVersionRequiredPage } from '../pages/ClientVersionRequiredPage'
import { useSystemStore } from '../store/systemStore'
import i18n from '../i18n'

const PAGE_TITLES: Array<[string, string]> = [
  ['/settings', 'settings'],
  ['/profile', 'profile'],
  ['/connect', 'connect'],
  ['/link', 'link'],
  ['/restore', 'restore'],
  ['/burner', 'burner'],
  ['/privacy', 'privacy'],
  ['/chat', 'chat']
]

function useDocumentTitle(pathname: string) {
  useEffect(() => {
    const applyTitle = () => {
      if (pathname.startsWith('/login') || pathname.startsWith('/register')) return
      const match = PAGE_TITLES.find(([prefix]) => pathname.startsWith(prefix))
      document.title = match ? `${i18n.t(`common:page_titles.${match[1]}`)} · NYX` : 'NYX'
    }
    applyTitle()
    i18n.on('languageChanged', applyTitle)
    return () => i18n.off('languageChanged', applyTitle)
  }, [pathname])
}

function useRouteFocus(pathname: string) {
  useEffect(() => {
    if (pathname.startsWith('/login') || pathname.startsWith('/register')) return
    const frame = requestAnimationFrame(() => {
      const target =
        document.getElementById('main-content') ??
        document.querySelector<HTMLElement>('main h1, main [data-page-heading], h1')
      if (!target) return
      target.setAttribute('tabindex', '-1')
      target.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [pathname])
}

export function AppChrome({ children, overlays }: { children: ReactNode; overlays?: ReactNode }) {
  const { pathname } = useLocation()
  const { maintenance, serverUnreachable, checkStatus } = useSystemStore(
    useShallow((s) => ({
      maintenance: s.maintenance,
      serverUnreachable: s.serverUnreachable,
      checkStatus: s.checkStatus
    }))
  )

  useDocumentTitle(pathname)
  useRouteFocus(pathname)

  useEffect(() => {
    void checkStatus()
    const interval = setInterval(checkStatus, 60000)
    const handleOnline = () => void checkStatus()
    window.addEventListener('online', handleOnline)
    return () => {
      clearInterval(interval)
      window.removeEventListener('online', handleOnline)
    }
  }, [checkStatus])

  if (maintenance && !serverUnreachable) {
    return <MaintenancePage onRetry={checkStatus} />
  }

  return (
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
        {overlays}
        <div className="w-full h-dvh max-w-[1920px] mx-auto relative shadow-2xl overflow-hidden bg-bg-main flex flex-col pt-safe">
          <SystemBanner />
          <div
            id="main-content"
            tabIndex={-1}
            className="flex-1 w-full overflow-hidden relative focus:outline-none"
          >
            {children}
          </div>
        </div>
      </ErrorBoundary>
    </>
  )
}
