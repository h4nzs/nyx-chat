// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { lazy, Suspense } from 'react'
import { Navigate, Route, Routes } from 'react-router-dom'
import { MotionConfig } from 'framer-motion'
import { useShallow } from 'zustand/react/shallow'
import { AppChrome } from './components/AppChrome'
import { LoadingScreen } from './components/LoadingScreen'
import { PageWrapper } from './components/PageWrapper'
import { useAuthBoot } from './hooks/useAuthBoot'
import { useAuthStore } from './store/auth'

const Login = lazy(() => import('./pages/Login'))
const Register = lazy(() => import('./pages/Register'))
const Restore = lazy(() => import('./pages/Restore'))
const LinkDevicePage = lazy(() => import('./pages/LinkDevicePage'))
const PqDeviceBenchPage = lazy(() => import('./pages/PqDeviceBenchPage'))
const BurnerChat = lazy(() => import('./pages/BurnerChat'))
const NotFoundPage = lazy(() => import('./pages/NotFoundPage'))

const RootRedirect = () => {
  const { isBootstrapping, user, hasRestoredKeys } = useAuthStore(
    useShallow((s) => ({
      isBootstrapping: s.isBootstrapping,
      user: s.user,
      hasRestoredKeys: s.hasRestoredKeys
    }))
  )
  if (isBootstrapping) return <LoadingScreen />
  if (user && hasRestoredKeys) return <Navigate to="/chat" replace />
  return <Navigate to="/login" replace />
}

export default function PublicApp() {
  useAuthBoot()
  const { isBootstrapping, user, hasRestoredKeys } = useAuthStore(
    useShallow((s) => ({
      isBootstrapping: s.isBootstrapping,
      user: s.user,
      hasRestoredKeys: s.hasRestoredKeys
    }))
  )

  return (
    <MotionConfig reducedMotion="user">
      <AppChrome>
        <Suspense fallback={<LoadingScreen />}>
          <Routes>
            <Route path="/" element={<RootRedirect />} />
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
            <Route
              path="*"
              element={
                <PageWrapper>
                  <NotFoundPage />
                </PageWrapper>
              }
            />
          </Routes>
        </Suspense>
      </AppChrome>
    </MotionConfig>
  )
}
