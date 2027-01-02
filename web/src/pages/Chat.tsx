// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { lazy, Suspense, useEffect, useState, useCallback } from 'react'
import ChatList from '@components/ChatList'
import ChatWindow from '@components/ChatWindow'
import { useConversationStore } from '@store/conversation'
import { useAuthStore } from '@store/auth'
import { useShallow } from 'zustand/react/shallow'
import { getParticipantUserId } from '@nyx/shared'
import { motion, AnimatePresence } from 'framer-motion'
import { useOrientation } from '@hooks/useOrientation'
import { useParams } from 'react-router-dom'
import ConnectionStatusBanner from '@components/ConnectionStatusBanner'
import { FiMessageSquare } from 'react-icons/fi'
import { asConversationId } from '@nyx/shared'
import { useTranslation } from 'react-i18next'
import { setActiveConversation } from '@lib/mailboxDelivery'

const GroupInfoPanel = lazy(() => import('@components/GroupInfoPanel'))
const UserInfoPanel = lazy(() => import('@components/UserInfoPanel'))
const OnboardingTour = lazy(() => import('@components/OnboardingTour'))

export default function Chat() {
  const { t } = useTranslation('chat')
  const { conversationId: rawConversationId } = useParams<{ conversationId: string }>()
  const conversationId = rawConversationId ? asConversationId(rawConversationId) : undefined

  const {
    activeId,
    openConversation,
    loadConversations,
    isSidebarOpen,
    toggleSidebar,
    loading,
    initialLoadCompleted
  } = useConversationStore(
    useShallow((state) => ({
      activeId: state.activeId,
      openConversation: state.openConversation,
      loadConversations: state.loadConversations,
      isSidebarOpen: state.isSidebarOpen,
      toggleSidebar: state.toggleSidebar,
      loading: state.loading,
      initialLoadCompleted: state.initialLoadCompleted
    }))
  )

  const activeConversation = useConversationStore((state) =>
    // Subscribe to the open conversation only; a new message elsewhere must not re-render this page.
    state.conversations.find((c) => c.id === activeId)
  )

  const user = useAuthStore((state) => state.user)
  const { isLandscape } = useOrientation()
  const [isTourOpen, setIsTourOpen] = useState(false)

  const peerUser =
    user && activeConversation && !activeConversation.isGroup
      ? activeConversation.participants.find((p) => getParticipantUserId(p) !== user.id)
      : null

  useEffect(() => {
    if (user && !loading && !initialLoadCompleted) {
      loadConversations()
    }
  }, [user, loading, initialLoadCompleted, loadConversations])

  useEffect(() => {
    if (conversationId && conversationId !== activeId) {
      openConversation(conversationId)
    }
  }, [conversationId, activeId, openConversation])

  useEffect(() => {
    setActiveConversation(activeId ?? null)
  }, [activeId])

  useEffect(() => () => setActiveConversation(null), [])

  const isBootstrapping = useAuthStore((state) => state.isBootstrapping)
  useEffect(() => {
    if (user && !isBootstrapping && user.hasCompletedOnboarding === false) {
      setIsTourOpen(true)
    }
  }, [user?.hasCompletedOnboarding, user, isBootstrapping])

  const handleCloseTour = useCallback(() => setIsTourOpen(false), [])
  const [isDesktopLayout, setIsDesktopLayout] = useState(
    () => window.innerWidth >= 1024 || (window.innerWidth >= 768 && isLandscape)
  )

  useEffect(() => {
    const updateLayout = () => {
      setIsDesktopLayout(window.innerWidth >= 1024 || (window.innerWidth >= 768 && isLandscape))
    }
    updateLayout()
    window.addEventListener('resize', updateLayout)
    return () => window.removeEventListener('resize', updateLayout)
  }, [isLandscape])

  return (
    <div className="h-full w-full flex bg-bg-main text-text-primary font-sans overflow-hidden">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-[100] focus:rounded-lg focus:bg-bg-surface focus:px-4 focus:py-2 focus:text-sm focus:font-bold focus:text-text-primary focus:shadow-neu-flat"
      >
        {t('skip_to_content')}
      </a>
      <ConnectionStatusBanner />

      <AnimatePresence>
        {isSidebarOpen && !isDesktopLayout && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
            onClick={toggleSidebar}
            className="fixed inset-0 bg-black/60 z-30 md:hidden backdrop-blur-sm"
          />
        )}
      </AnimatePresence>

      <AnimatePresence>
        {isSidebarOpen && !isDesktopLayout && (
          <motion.aside
            initial={{ x: '-100%' }}
            animate={{ x: 0 }}
            exit={{ x: '-100%' }}
            transition={{ type: 'spring', stiffness: 300, damping: 30 }}
            className="fixed inset-y-0 left-0 w-[85%] max-w-sm bg-bg-main border-r border-text-secondary/10 z-40 shadow-2xl"
          >
            <ChatList />
          </motion.aside>
        )}
      </AnimatePresence>

      {isDesktopLayout && (
        <aside
          className="
          relative z-20 h-full 
          w-1/3 lg:w-1/4 2xl:w-1/5 
          bg-bg-main border-r border-text-secondary/10 dark:border-black/10
          shadow-neu-flat-light dark:shadow-neu-flat-dark
        "
        >
          <ChatList />
        </aside>
      )}

      <main
        id="main-content"
        tabIndex={-1}
        className="flex-1 flex flex-col h-full min-w-0 bg-bg-main relative z-10"
      >
        {activeId && activeConversation ? (
          <ChatWindow key={activeId} id={activeId} onMenuClick={toggleSidebar} />
        ) : (
          <div className="flex-1 flex flex-col h-full relative">
            <div className="absolute inset-0 shadow-neumorphic-pressed-light dark:shadow-neu-pressed-dark pointer-events-none"></div>

            {!isDesktopLayout && (
              <div className="md:hidden p-4 flex items-center flex-shrink-0 z-20">
                <button
                  type="button"
                  onClick={toggleSidebar}
                  aria-label={t('common:actions.menu')}
                  aria-expanded={isSidebarOpen}
                  className="
                    p-3 rounded-xl text-text-secondary bg-bg-main
                    shadow-neumorphic-convex-sm active:shadow-neumorphic-pressed-sm
                    transition-all
                  "
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="24"
                    height="24"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <line x1="3" y1="12" x2="21" y2="12" />
                    <line x1="3" y1="6" x2="21" y2="6" />
                    <line x1="3" y1="18" x2="21" y2="18" />
                  </svg>
                </button>
              </div>
            )}

            <div className="flex-1 flex flex-col items-center justify-center text-text-secondary p-8">
              <div className="p-8 rounded-full bg-bg-surface shadow-neumorphic-convex mb-6">
                <FiMessageSquare size={64} className="opacity-50" />
              </div>
              <h2 className="text-2xl font-black uppercase tracking-widest mb-2">
                {t('empty_state.title')}
              </h2>
              <p className="font-mono text-sm">{t('empty_state.subtitle')}</p>
            </div>
          </div>
        )}
      </main>

      <AnimatePresence>
        {activeId && activeConversation && isDesktopLayout && (
          <motion.aside
            initial={{ x: '100%' }}
            animate={{ x: 0 }}
            exit={{ x: '100%' }}
            transition={{ type: 'spring', stiffness: 300, damping: 30 }}
            className="
              hidden 2xl:flex w-1/4 h-full 
              bg-bg-main border-l border-text-secondary/10 dark:border-black/10
              shadow-[-5px_0_15px_rgba(0,0,0,0.05)] z-20
            "
          >
            <Suspense
              fallback={
                <div className="w-full h-full flex items-center justify-center">
                  <div className="w-6 h-6 border-2 border-accent border-t-transparent rounded-full animate-spin"></div>
                </div>
              }
            >
              {activeConversation.isGroup ? (
                // The embedded sidebar never closes; the overlay panel owns Escape.
                <GroupInfoPanel
                  conversationId={asConversationId(activeId)}
                  onClose={() => {}}
                  closeOnEscape={false}
                />
              ) : (
                peerUser && <UserInfoPanel userId={peerUser.id} />
              )}
            </Suspense>
          </motion.aside>
        )}
      </AnimatePresence>

      <Suspense fallback={null}>
        <OnboardingTour isOpen={isTourOpen} onClose={handleCloseTour} />
      </Suspense>
    </div>
  )
}
